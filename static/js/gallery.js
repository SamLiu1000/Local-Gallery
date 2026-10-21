/* ============================================================
   gallery.js - 高性能图片画廊（v5 - 按需加载 + 进度条）
     从用户选择的文件夹直接加载图片，支持子文件夹递归导入、虚拟滚动、懒加载、网格/瀑布流布局
     新增：渐进式渲染、文件夹加载进度条、按需加载子文件夹
     ============================================================ */

const Gallery = (() => {
    const t = (typeof I18n !== 'undefined' ? I18n.t : (s) => s);

    // DOM
    let galleryScroll, galleryGrid, loadingIndicator, loadMoreIndicator, endIndicator;
    let bgOpStatusEl;
    let layoutBtns, thumbnailSlider, thumbnailSizeValue, sortSelect;
    let imageCountEl, btnShowPromptCount, btnInertiaToggle;

    // 安全调用 App.showToast
    function showToast(message, type) {
        // Translate known toast keys; pass through raw strings as-is
        const translated = typeof I18n !== 'undefined' ? I18n.t(message) : message;
        if (typeof App !== 'undefined' && App.showToast) {
            App.showToast(translated, type);
        }
    }

    // 状态
    let images = [];              // 所有图片: { id, path, name, size, lastModified, metadata, url, file, rootPath, rootId, folder, relativePath, thumbnailUrl, displayName }
    let imageMap = new Map();     // id → image object，用于 O(1) 查删（增量刷新）
    let filteredImages = [];      // 过滤后的图片（当前显示的）
    let selectedImages = new Set();
    let currentLayout = 'grid';
    let thumbnailSize = 220;

    // ★ 手机版视觉缩放：布局计算时缩略图尺寸减半（纯前端显示，不改动保存的设置）
    function getThumbSize() {
        return document.body.classList.contains('mobile')
            ? Math.max(60, Math.round(thumbnailSize / 2))
            : thumbnailSize;
    }
    let sortOrder = 'date-desc';
    let showPromptCount = false;    // 是否显示提示词版本数量
    let promptCountMap = {};        // imagePath → count

    // ★ debug：前端"文件夹切换"逐步日志。写入 user/debug-switch.log(经 WailsBridge
    //   debugSwitchLogBatch 落盘)，并同步打 console。为避免低频 websocket 刷爆，
    //   先攒进 _traceBuf，满 20 条或每 300ms 批量发一次。
    const _traceBuf = [];
    function trace(...args) {
        const line = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
        _traceBuf.push(`+${performance.now().toFixed(0)}ms ${line}`);
        if (_traceBuf.length >= 20) flushTrace();
        try { console.log('[TRACE]', line); } catch (e) {}
    }
    function flushTrace() {
        if (_traceBuf.length === 0) return;
        const batch = _traceBuf.splice(0, _traceBuf.length);
        if (typeof WailsBridge !== 'undefined' && WailsBridge.debugSwitchLogBatch) {
            WailsBridge.debugSwitchLogBatch(batch);
        }
    }
    setInterval(flushTrace, 300);
    let currentFolderFilter = null; // 当前文件夹过滤路径
    let currentTagFilter = null;     // 当前标签过滤 ID（null 表示不在标签视图）
    let folderTagExtraPaths = null;  // 文件夹标签：手动标记该标签、但不在文件夹内的图片路径集合（标签视图=文件夹内容∪手动标记）
    const DOM_KEEP = 250;           // IntersectionObserver 预加载前后各覆盖的图片张数
    let currentFavoriteFilter = false; // 当前是否在收藏视图
    let isFilteringActive = false;

    // ★ 手机端体验：记录最后成功加载的文件夹（持久化到服务器设置）。
    //   页面重新打开时自动恢复一次；render() 发现"应显示文件夹却空了"时自愈重载。
    let lastLoadedFolderPath = null;
    let lastFolderRestoreAttempted = false; // 每次页面加载只自动恢复一次，避免干扰"全部图片"空态
    let lastFolderRestoring = false;

    // ★ 内存优化：全局 images 数组软上限（LRU 式淘汰旧文件夹的服务端图片）。
    //   images 跨文件夹切换只增不减（用于快速缓存切换），大库浏览久了会膨胀。
    //   超过上限时保留"当前视图 + 最近访问"的文件夹，淘汰更早的 _fromServer 图片。
    const IMAGES_CACHE_MAX = 8000;
    const IMAGES_KEEP_RECENT_FOLDERS = 10; // 最近访问的文件夹数量
    let recentFolderKeys = [];              // MRU 在前

    // 记录一次文件夹访问（切换视图时调用）
    function noteFolderVisited(normalizedFolder) {
        const key = normalizedFolder || '__root__';
        recentFolderKeys = [key, ...recentFolderKeys.filter(k => k !== key)].slice(0, IMAGES_KEEP_RECENT_FOLDERS);
    }

    // 超过上限时淘汰最旧文件夹的服务端图片（保留当前/最近访问的文件夹）
    // ★ 节流：大文件夹（如 99k 张）深分页时每次 render 都超上限，重建保护 Set 是 O(n)，
    //   用滞后水位(1.25×) + 时间间隔(3s)限制触发频率。
    let _lastPruneAt = 0;
    function pruneImagesCache() {
        const _now = Date.now();
        if (images.length <= IMAGES_CACHE_MAX) return;
        if (images.length < IMAGES_CACHE_MAX * 1.25 && _now - _lastPruneAt < 3000) return;
        _lastPruneAt = _now;
        const keepKeys = new Set(recentFolderKeys);
        // ★ 深分页保护（终极修复）：当前视图 filteredImages 引用到的图片按 path 直接保护。
        //   之前用 folderKey 前缀匹配，但 rootId/rootPath/folder 的组合在不同加载路径下
        //   键格式不一致，保护会漏——日志证实：深分页浏览中当前文件夹图片仍被整批淘汰
        //   （淘汰 864 张后 images=8500 < filtered=15500，"已到底"显示 8864）。
        //   引用级保护不依赖任何键格式，绝对可靠。
        const protectedPaths = new Set();
        if (currentFolderFilter && filteredImages && filteredImages.length) {
            for (let i = 0; i < filteredImages.length; i++) protectedPaths.add(filteredImages[i].path);
        }
        // ★ 保护判断必须用前缀匹配：浏览根目录 R 时,图片的 folderKey 是
        //   "R/相对子文件夹"（imageFolderKey 会把 folder 列拼在 rootPath 后）,
        //   与 keepKeys 里的 "R" 永远不相等 → 当前正在浏览的图片被当成
        //   "旧文件夹"整批淘汰（表现为滚动到底只剩 8 千多张 + "已到底部"）。
        //   规则：folderKey 等于某保护键,或是某保护键的子路径,即受保护；
        //   反向（保护键是 folderKey 的子路径,如浏览子文件夹时保护其父级其余图片）不需要。
        const isProtected = (folderKey) => {
            if (keepKeys.has(folderKey)) return true;
            for (const k of keepKeys) {
                if (folderKey.startsWith(k + '/')) return true;
            }
            return false;
        };
        const removable = [];
        for (let i = 0; i < images.length; i++) {
            const img = images[i];
            if (!img._fromServer) continue;
            if (protectedPaths.has(img.path)) continue;
            // ★ GC 优化：用缓存好的 folderKey,避免每轮 repeat 字符串替换
            const folderKey = imageFolderKey(img);
            if (!isProtected(folderKey)) {
                removable.push(img);
            }
        }
        if (removable.length === 0) return;
        // 数组顺序近似"先访问的在前"，从最早的开始淘汰到上限以下
        const overflow = images.length - IMAGES_CACHE_MAX;
        const removeCount = Math.min(removable.length, overflow);
        const removePaths = new Set();
        for (let i = 0; i < removeCount; i++) {
            removePaths.add(removable[i].path);
        }
        images = images.filter(img => !removePaths.has(img.path));
        invalidatePathIndex();
        console.log(`[Gallery] 内存优化：淘汰 ${removeCount} 张旧文件夹图片（上限 ${IMAGES_CACHE_MAX}），当前 ${images.length}，当前视图保护 ${protectedPaths.size} 张`);
    }
    let folderAbortController = null; // 问题一：文件夹切换中断控制器
    let folderLoadTotal = 0;          // 当前文件夹服务器的图片总数
    let folderLoadOffset = 0;         // 已加载偏移量
    const FOLDER_LOOKAHEAD = 1000;   // 视窗后方保持预加载的图片张数（大文件夹如 99k 张时减少批次数）
    const FOLDER_FETCH_BATCH = 1000; // 后端单次分页上限，滚动中提前拉满一批
    // ★ 正在扫描的根目录集合（模块作用域）：导入期间 offset>=total 不再视为"已加载完"，
    //   否则初期把首批拉满后（offset==total==当时的 total），扫描继续加图，
    //   滚动分页与流式补图都被 offset>=total 挡死，表现为"导入初期偶发卡死，刷新才恢复"。
    //   ★ 必须在模块作用域：原先声明在 scan:complete 的 if 块内，外部函数引用会抛
    //   "_scanActiveFor is not defined"——且只在 offset>=total（到底部）时因短路求值
    //   才触发，表现为"快到底必报错、加载中断、指示器卡死、无法继续滚动"。
    const _activeScanRoots = new Set();
    function _scanActiveFor(folderPath) {
        if (!folderPath || _activeScanRoots.size === 0) return false;
        const n = folderPath.replace(/\\/g, '/');
        for (const r of _activeScanRoots) {
            if (n === r || n.startsWith(r + '/')) return true;
        }
        return false;
    }
    let isLoadingMoreFolder = false;  // 防止重复触发增量加载
    let _loadMoreStartedAt = 0;        // 增量加载开始时刻（超时自愈用）
    let _loadMoreFollowupTimer = null; // 增量加载后继续检查，避免停在批次边界
    let folderCacheMeta = {};         // { [normalizedFolderPath]: { total: number } }  切换文件夹时优先使用缓存，避免重复请求后端
    // ★ 标签视图增量加载状态（标签结果超过 FOLDER_LOOKAHEAD 时按路径分批拉取）
    let tagPaths = [];                // 当前标签的全部图片路径
    let tagLoadTotal = 0;             // 标签图片总数
    let tagLoadOffset = 0;            // 已加载偏移量
    // ★ 收藏视图增量加载状态（同标签，收藏超过首屏数量时分批拉取）
    let favPaths = [];                // 当前收藏的全部图片路径
    let favLoadTotal = 0;             // 收藏图片总数
    let favLoadOffset = 0;            // 已加载偏移量
    let importedRoots = [];         // [{ rootId, path, name, handleName, displayName }]
    let importedRootsLoaded = false; // ★ 启动时 importedRoots 是否已从后端恢复（防止未就绪时保存不完整列表）
    let isEditMode = false;         // 编辑模式：单击选择，双击预览
    let onEditModeChange = null;    // 编辑模式变化回调

    // 批量反推状态
    let batchQueue = [];
    let batchRunning = false;
    let batchPaused = false;
    let batchStopped = false;
    let batchCompleted = 0;
    let batchFailed = 0;
    let batchTotal = 0;
    let batchResolve = null; // Promise resolve for pause wait
    let batchAbortController = null; // 批量反推取消控制器（停止时中断在飞的 API 请求）
    let batchHideTimer = null;       // 进度条延迟隐藏定时器（新任务启动时先清除）

    // 内部退出编辑模式（App 对象上没有 setEditMode，必须走本模块）
    function exitEditMode() {
        if (!isEditMode) return;
        isEditMode = false;
        clearSelection();
        if (onEditModeChange) onEditModeChange(false);
    }

    // ★ 待执行的文件操作（'copy' | 'move' | null）：
    //   点击批量"复制到/移动到"按钮后进入待选状态，用户在左侧导航栏点目标文件夹 → 确认 → 执行
    let pendingFileOp = null;

    function setPendingFileOp(mode) {
        pendingFileOp = mode;
        document.body.classList.add('file-op-pending');
        updatePendingOpButtons();
    }

    function clearPendingFileOp() {
        pendingFileOp = null;
        document.body.classList.remove('file-op-pending');
        updatePendingOpButtons();
    }

    function getPendingFileOp() {
        return pendingFileOp;
    }

    function updatePendingOpButtons() {
        const btnCopy = document.getElementById('btnBatchCopy');
        const btnMove = document.getElementById('btnBatchMove');
        if (btnCopy) btnCopy.classList.toggle('btn-accent', pendingFileOp === 'copy');
        if (btnMove) btnMove.classList.toggle('btn-accent', pendingFileOp === 'move');
    }

    // 在左侧导航栏选中目标文件夹后调用：确认后执行挂起的复制/移动
    async function confirmPendingFileOp(targetPath) {
        const mode = pendingFileOp;
        if (!mode) return;
        const selected = getSelectedImages();
        if (selected.length === 0) {
            clearPendingFileOp();
            return;
        }
        const folderName = String(targetPath).split(/[\\/]/).pop() || targetPath;
        const ok = confirm(
            (mode === 'move' ? t('batch.confirm_move_to') : t('batch.confirm_copy_to'))
                .replace('{n}', selected.length)
                .replace('{folder}', folderName)
        );
        if (!ok) return; // 取消后保持待选状态，可继续选择其他文件夹
        clearPendingFileOp();
        if (mode === 'move') {
            await batchMove(targetPath);
        } else {
            await batchCopy(targetPath);
        }
    }

    // Esc 退出待选状态
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && pendingFileOp) {
            clearPendingFileOp();
        }
    });

    // ==================== 文件操作后的实时刷新 ====================

    // 从后端重拉一个文件夹（含子树）并替换内存中的对应数据
    async function reloadFolderIntoMemory(folderPath) {
        const normalized = String(folderPath || '').replace(/\\/g, '/');
        if (!normalized) return;
        try {
            const result = await loadImagesFromServer(normalized, 0, 999999);
            const fresh = result.images || [];
            // 移除该文件夹子树下的旧数据
            images = images.filter(img => {
                if (!img._fromServer) return true;
                const k = imageFolderKey(img);
                return !(k === normalized || k.startsWith(normalized + '/'));
            });
            // 合并新数据（去重）
            const existIDs = new Set(images.map(i => i.id));
            for (const im of fresh) {
                if (im.id && !existIDs.has(im.id)) images.push(im);
            }
            folderCacheMeta[normalized] = { total: result.total || fresh.length };
        } catch (err) {
            console.warn('[Gallery] 刷新文件夹数据失败:', normalized, err);
        }
    }

    // 按当前视图重新渲染（复用各布局的分渲染逻辑）
    function rerenderCurrentView() {
        if (currentTagFilter || currentFavoriteFilter) {
            refreshCurrentFilteredView();
            return;
        }
        applyCurrentFilter({ includeDescendants: true });
        sortImages();
        const displayImages = isFilteringActive ? filteredImages : images;
        if (displayImages.length > 100) {
            if (currentLayout === 'masonry') {
                renderMasonry(displayImages);
            } else if (currentLayout === 'pinterest') {
                renderPinterest(displayImages);
            } else if (currentLayout === 'list') {
                renderList(displayImages);
            } else {
                progressiveRender(displayImages);
            }
        } else {
            render();
        }
        updateImageCount();
    }

    // 文件操作（移动/复制/删除）完成后调用：重拉受影响文件夹并实时刷新当前视图
    async function refreshAfterFileOp(affectedFolders) {
        const folders = [...new Set((affectedFolders || []).filter(Boolean).map(f => String(f).replace(/\\/g, '/')))];
        for (const f of folders) {
            await reloadFolderIntoMemory(f);
        }
        invalidatePathIndex();
        images = _dedupImages(images);
        rerenderCurrentView();
    }

    const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.avif', '.svg']);
    const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mkv']);
    window.tagDropdownColumnMode = 1; // 标签下拉菜单列数：1=单列（默认），2=双列

    // 搜索模式
    let isSearchMode = false;       // 是否处于搜索结果展示模式
    let searchResults = [];         // 搜索结果图片数组
    let searchTotalCount = 0;       // 搜索结果总数
    let searchQuery = '';           // 当前搜索关键词

    // ===== P3: 动态批量大小 =====
    /**
     * 根据设备性能动态调整并发解析的批量大小
     * - 移动设备：5
     * - 高端桌面（8+ 核心）：20
     * - 标准桌面：15
     * - 低端桌面：10
     * @returns {number} 最优批量大小
     */
    function getOptimalBatchSize() {
        const cores = navigator.hardwareConcurrency || 4;
        const isMobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
        if (isMobile) return 5;
        if (cores >= 8) return 20;
        if (cores >= 6) return 15;
        return 10;
    }

    // 虚拟滚动
    let scrollTop = 0;
    let containerHeight = 0;
    let renderedRange = { start: 0, end: 0 };
    let _lastRenderScrollTop = -1;    // 滞回：上次渲染时的 scrollTop，防止行边界振荡
    // ★ 虚拟滚动 DOM 缓冲：
    //   - 小缩略图（<220px）：按像素预算（2000px）换算缓冲行数——小图列数多，
    //     固定行数会让窗口内卡片暴涨 3 倍（120px 时 ~1700 张），惯性连续滚动
    //     每帧都付布局/绘制这笔钱，表现为掉帧；按像素预算后卡片总数有上限。
    //   - 大缩略图（≥220px）：固定 50 行（用户定版：宁多备、不露白）。
    const OVERSCAN_PX = 2000;            // 视窗上/下各多备的像素量
    const OVERSCAN_MIN_ROWS = 2;         // 行高极大时的最少缓冲行数
    const OVERSCAN_LEGACY_ROWS = 50;     // 大缩略图（≥220px）固定缓冲行数
    const OVERSCAN_THUMB_THRESHOLD = 220; // 小图/大图缓冲策略的分界尺寸
    function overscanRows(rowH) {
        if (getThumbSize() >= OVERSCAN_THUMB_THRESHOLD) return OVERSCAN_LEGACY_ROWS;
        return Math.max(OVERSCAN_MIN_ROWS, Math.ceil(OVERSCAN_PX / Math.max(1, rowH)));
    }

    // ★ 图片预取窗口：前后各 50 行（与 DOM 缓冲对齐，用户定版）。
    //   行高用 getThumbSize()+44 近似（网格卡片高 36px 信息栏 + 8px 间距；
    //   瀑布流/列表行高略有出入，作为调度器的估算足够）。
    const PREFETCH_ROWS = 50;
    function prefetchPx() {
        return PREFETCH_ROWS * (getThumbSize() + 44);
    }

    // ★ 滚动状态（模块级，供 IntersectionObserver 和 scroll 防抖共享）
    let _isScrolling = false;

    // ★ 惯性滚动引擎（油门+滑行模型）：每格滚轮 = 踩一脚油门给速度加冲量，
    //   之后每帧固定摩擦自然滑停——手感对齐"中键按住拖动"：连击越密越快，
    //   停手滑行渐停。唯一用户参数 _inertiaPower(0-100)，映射冲量与速度上限；
    //   摩擦/停止阈值为内部常数，不再暴露散装调参项。
    let _inertiaEnabled = false;         // 用户是否开启惯性滚动（默认关闭）
    let _inertiaPower = 10;              // 滑行力度 0-100（默认 10：轻快跟手）
    let _inertiaAnalog = false;          // 无级滚动模式：滚轮速率连续映射为滚动速度（默认关闭）
    let _inertiaV = 0;                   // 当前速度（px/帧）

    // ★ 无级模式状态与常数：把离散的滚轮事件流当作连续输入的采样，
    //   用事件间隔估计滚动速率（EMA 平滑），速度渐近追踪目标 →
    //   "快甩快滑、慢滚慢移"，输出不再按格量化。无旁路、无停顿，
    //   跟手优先：反向输入直接换向，停手后快速缓降 + 加强摩擦短促滑停。
    let _analogRate = 0;                 // 平滑滚动速率（px/ms，有符号）
    let _analogLastWheelTime = 0;        // 上一个 wheel 事件时刻
    let _analogAccum = 0;                // 亚像素位移累加器（低速爬行时凑满整数像素才滚动）
    const ANALOG_HOLD_MS = 300;          // 追踪窗口：窗口内目标速度由速率主导
    const ANALOG_EMA = 0.5;              // 速率低通系数（越大越跟手，越小越平滑）
    const ANALOG_FRICTION = 0.8;         // 无级模式停手滑行摩擦（比油门模式强：刹车跟手）
    const ANALOG_TRACK_MS = 90;          // 速度渐近追踪时间常数（ms，减速/刹车平滑度）
    const ANALOG_ACCEL_MS = 150;         // 加速斜坡时间常数（ms）：起步逐步加速，无突跳

    // ★ 拖拽滚动状态
    let _dragScroll = { active: false, pointerId: -1, startY: 0, startScroll: 0, lastY: 0, lastTime: 0, velocity: 0, rafId: 0 };
    let _inertiaId = null;               // requestAnimationFrame ID
    let _inertiaScrolling = false;       // 一次性令牌：保护本次 scrollBy 不被取消
    let _lastFrameTime = performance.now(); // 上一帧时间
    // ★ 惯性滑行曲线（恢复原始手感）：纯指数摩擦衰减——每格滚轮给一脚冲量，
    //   速度按固定比例衰减至停止（每帧保留 0.865，60fps 基准按帧时长归一）
    const INERTIA_FRICTION = 0.865;      // 每帧速度保留比例
    const INERTIA_MIN_V = 0.4;           // 停止阈值（px/帧）

    // 固定行高瀑布流布局缓存
    let masonryLayout = [];          // [{imgIndex, row, x, y, w, h}]
    let masonryTotalHeight = 0;      // 容器总高度 px
    let masonryRowHeight = 0;        // 计算时的行高（变化时重新计算）
    let masonryContainerWidth = 0;   // 计算时的容器宽度（resize 时重新计算）
    let masonryLayoutVersion = 0;    // 递增以触发重渲染
    let masonryFirstId = '';         // 布局中第一张图片的 id（检测数据替换）
    let masonryRenderedRange = null; // 上次实际渲染的可见行范围 {first,last,version,firstId}
                                     // ★ 滚动帧守卫：范围未变就不重建 DOM，避免已加载图片
                                     //   被拆掉重建而闪黑块（masonry 卡片是绝对定位，
                                     //   位置只由布局决定，与滚动距离无关，可安全跳过）
    let pinterestRenderedRange = null; // pinterest 同上 {band,version,firstId}（频带量化守卫）
    const PINTEREST_BAND = 512;        // pinterest 滚动频带（px）：同带内跳过 DOM 操作
    let listRenderedRange = null;      // list 同上 {firstIdx,lastIdx,version,firstId}

    // 竖版瀑布流（Pinterest 风格）布局缓存：固定列宽，不定高度
    let pinterestLayout = [];        // [{imgIndex, col, x, y, w, h}]
    let pinterestTotalHeight = 0;    // 容器总高度 px
    let pinterestColCount = 0;       // 计算时的列数
    let pinterestColWidth = 0;       // 计算时的列宽
    let pinterestContainerWidth = 0; // 计算时的容器宽度
    let pinterestLayoutVersion = 0;  // 递增以触发重渲染
    let pinterestFirstId = '';       // 布局中第一张图片的 id（检测数据替换）
    // ★ y 排序索引：滚动帧的可见范围查询用二分（原实现每帧 O(N) filter/reduce，
    //   图库上万张时是 pinterest 特有的掉帧源）
    let pinterestByY = [];           // 按 y 升序的布局项引用
    let pinterestPrefixMaxIdx = [];  // y 序前缀的最大 imgIndex（查视窗内最后一张图 O(logN)）
    let pinterestMaxItemH = 0;       // 最高卡片高度（可见范围下界回退用）

    // 列表模式缓存：每行固定高度（getThumbSize()），绝对定位
    let listLayoutVersion = 0;       // 递增以触发重渲染
    let listFirstId = '';            // 布局中第一张图片的 id
    let listTotalHeight = 0;         // 容器总高度
    let listRowHeight = 0;           // 计算时的行高
    let listContainerWidth = 0;      // 计算时的容器宽度

    // 懒加载
    let intersectionObserver = null;

    // 回调
    let onImageClick = null;
    let onSelectionChange = null;
    let onFolderTreeChange = null; // 文件夹树变化回调（重命名后通知侧边栏刷新）
    let activeImagePath = null;    // 当前点中的图片路径（用于高亮光晕）

    // ===== 渐进式渲染 & 进度条 =====
    let progressiveRenderTimer = null;
    let progressiveRenderCancel = false;

    let isProgressiveRendering = false;

    // ==================== 初始化 ====================

    async function init(callbacks) {
        galleryScroll = document.getElementById('galleryScroll');
        galleryGrid = document.getElementById('galleryGrid');
        loadingIndicator = document.getElementById('loadingIndicator');
        loadMoreIndicator = document.getElementById('loadMoreIndicator');
        endIndicator = document.getElementById('galleryEndIndicator');
        layoutBtns = document.querySelectorAll('.layout-option');
        const layoutDropdownBtn = document.getElementById('layoutDropdownBtn');
        const layoutDropdownIcon = document.getElementById('layoutDropdownIcon');
        const layoutDropdownMenu = document.getElementById('layoutDropdownMenu');
        thumbnailSlider = document.getElementById('thumbnailSize');
        thumbnailSizeValue = document.getElementById('thumbnailSizeValue');
        sortSelect = document.getElementById('sortOrder');
        imageCountEl = document.getElementById('imageCount');
        bgOpStatusEl = document.getElementById('bgOpStatus');
        btnShowPromptCount = document.getElementById('btnShowPromptCount');
        btnInertiaToggle = document.getElementById('btnInertiaToggle');

        // 从服务器同步视图设置（服务器优先）
        try {
            await refreshThumbGen();
            if (typeof Storage !== 'undefined' && Storage.getSetting) {
                const savedThumbSize = await Storage.getSetting('thumbnailSize', null);
                if (savedThumbSize) thumbnailSize = parseInt(savedThumbSize);
                const savedSort = await Storage.getSetting('sortOrder', null);
                if (savedSort) sortOrder = savedSort;
                const savedLayout = await Storage.getSetting('galleryLayout', null);
                if (savedLayout) currentLayout = savedLayout;
                const savedPromptCount = await Storage.getSetting('showPromptCount', null);
                if (savedPromptCount !== null) {
                    showPromptCount = savedPromptCount;
                }
                const savedInertia = await Storage.getSetting('inertiaEnabled', null);
                if (savedInertia !== null) {
                    _inertiaEnabled = savedInertia;
                }
                // 恢复滑行力度（0-100；旧版散装参数不再读取）
                const savedPower = await Storage.getSetting('inertiaPower', null);
                if (savedPower !== null) _inertiaPower = Math.max(0, Math.min(100, parseInt(savedPower) || 10));
                // 恢复无级滚动模式
                const savedAnalog = await Storage.getSetting('inertiaAnalog', null);
                if (savedAnalog !== null) _inertiaAnalog = !!savedAnalog;
            }
        } catch (e) { /* 静默 */ }

        // 应用恢复的缩略图大小到 UI
        if (thumbnailSlider) thumbnailSlider.value = thumbnailSize;
        if (thumbnailSizeValue) thumbnailSizeValue.textContent = thumbnailSize + 'px';
        // 应用恢复的排序方式到 UI
        if (sortSelect) sortSelect.value = sortOrder;
        // 应用恢复的布局模式到 UI（更新下拉按钮图标 + 菜单选中态）
        layoutBtns.forEach(b => {
            b.classList.toggle('active', b.dataset.layout === currentLayout);
        });
        if (layoutDropdownIcon) {
            layoutDropdownIcon.className = 'icon icon-' + currentLayout;
        }
        // 应用恢复的提示词版本计数状态
        if (showPromptCount && btnShowPromptCount) {
            btnShowPromptCount.classList.add('active');
        } else if (!showPromptCount && btnShowPromptCount) {
            btnShowPromptCount.classList.remove('active');
        }
        // 应用恢复的惯性滚动状态
        if (btnInertiaToggle) {
            btnInertiaToggle.classList.toggle('active', _inertiaEnabled);
        }

        if (callbacks) {
            onImageClick = callbacks.onImageClick;
            onSelectionChange = callbacks.onSelectionChange;

            onEditModeChange = callbacks.onEditModeChange;
            if (callbacks.onFolderTreeChange) {
                onFolderTreeChange = callbacks.onFolderTreeChange;
            }
        }

        bindEvents();
        initIntersectionObserver();

        // 初始化收藏缓存
        refreshFavoriteCache();

        // 监听 Go 后端扫描完成事件，自动刷新当前文件夹
        try {
            if (window.runtime && window.runtime.EventsOn) {
                let pendingScanFolder = null;  // 正在为这个文件夹进行首次加载
                let loadedScanFolder = null;   // 已经为这个文件夹的 scan 加载完成
                let _scanCompleteLast = 0;      // scan:complete 重取当前文件夹的防抖时间戳
                let _scanCompleteTimer = null;  // ★ 尾随防抖：最后一次 scan:complete 后 1s 仍会重取
                // ★ _activeScanRoots/_scanActiveFor 已上移到模块作用域（FOLDER_FETCH_BATCH 附近），
                //   供 checkLoadMoreOnScroll/loadMoreFolderImages/_updateEndIndicator 等外部函数使用。
                window.runtime.EventsOn('scan:complete', (data) => {
                    console.log('[Gallery] 收到扫描完成事件:', data);
                    _bgOpScanning = false;
                    updateBgOpStatus();
                    const scanRoot = (data.rootPath || '').replace(/\\/g, '/');
                    // ★ 只清除本次扫描 root 子树下的缓存元数据，而不是 `folderCacheMeta = {}` 清空全部。
                    //   旧逻辑把**所有**文件夹的缓存元数据一次清空——之后点任何已缓存文件夹都命中失败，
                    //   退化成"showLoading(true) + 重拉 GetImages"（表现为"该文件夹已缓存，点击还是加载中很久"）。
                    //   真正的图片缓存 images 其实还在；只有被扫描的 root 内容可能变化，才需要重拉。
                    //   非扫描 root 的元数据立即保留，下一次点击直接缓存命中、不加载。
                    if (scanRoot) {
                        _activeScanRoots.delete(scanRoot);
                        for (const k of Object.keys(folderCacheMeta)) {
                            if (k === scanRoot || k.startsWith(scanRoot + '/')) {
                                delete folderCacheMeta[k];
                            }
                        }
                    }
                    if (currentFolderFilter && scanRoot &&
                        currentFolderFilter.replace(/\\/g, '/').startsWith(scanRoot)) {
                        // ★ 修复：扫描完成后必须重新拉取当前文件夹列表（forceRefresh:false，不做后端重扫）。
                        //   旧逻辑用 pendingScanFolder/loadedScanFolder 守卫跳过刷新——但若文件夹是在
                        //   扫描中途（image_cache 未写全）打开的，分页总数会冻结在部分数量上，
                        //   之后滚动不再加载（表现为"导入后只加载几百张就没反应"）。
                        //   统一重拉一次，用最终 total 校正分页状态。
                        // ★ 防抖（尾随）：导入多个根时 scan:complete 会频繁触发。旧写法
                        //   `if (now - last < 1000) return` 会把 1s 内的后续事件**整体丢弃**
                        //   ——若最后被丢弃的那次才轮到当前文件夹扫完，就永远没人重取，
                        //   分页总数冻结（表现为导入初期偶发卡死、刷新才恢复）。
                        //   改成尾随触发：1s 内合并，但最后一次事件后 1s 必然重取一次。
                        const now = Date.now();
                        if (_scanCompleteTimer) return;
                        const wait = _scanCompleteLast && now - _scanCompleteLast < 1000
                            ? 1000 - (now - _scanCompleteLast) : 0;
                        _scanCompleteTimer = setTimeout(() => {
                            _scanCompleteTimer = null;
                            _scanCompleteLast = Date.now();
                            // ★ 用户已通过流式补图/翻页深入该文件夹（超过第一批）时，
                            //   不做全量重取——重取会把已加载内容重置回 500 张并重建网格，
                            //   销毁全部在途缩略图请求（表现为"导入完成后已出的图全部消失"）。
                            //   流式补图每批都用后端返回的 total 校正 folderLoadTotal，
                            //   扫描结束后 offset<total 的分页照常工作，无需重置。
                            if (folderLoadOffset > FOLDER_FETCH_BATCH) {
                                console.log('[Gallery] 扫描完成：已深入加载，跳过重取保持现场, offset=', folderLoadOffset);
                                return;
                            }
                            console.log('[Gallery] 扫描完成，重新拉取当前文件夹:', currentFolderFilter);
                            filterByFolder(currentFolderFilter, null, { forceRefresh: false });
                        }, wait);
                    }
                    // ★ 扫描完成后刷新整棵树，导入后的子文件夹和展开按钮需要后端完整树数据
                    if (typeof Sidebar !== 'undefined' && Sidebar.refreshFolderTree) {
                        Sidebar.refreshFolderTree();
                    } else if (typeof Sidebar !== 'undefined' && Sidebar._updateSingleFolderCount) {
                        Sidebar._updateSingleFolderCount(scanRoot);
                    }
                });
                // 开始加载时设 pending，完成后移入 loaded
                Gallery._beginScanLoad = (fp) => { pendingScanFolder = fp; loadedScanFolder = null; };
                Gallery._finishScanLoad = (fp) => { if (pendingScanFolder === fp) { pendingScanFolder = null; loadedScanFolder = fp; } };
                // ★ 供 sidebar 轮询判断：当前文件夹已深入分页（超过第一批）时，
                //   scan:complete 的重取会清空已加载内容、重置回第一页并全量重绘
                //   （表现为滚动中计数骤降、页面闪动、之后只能慢慢补回）。
                //   深分页时靠 _scanStreamLoad/分页的 total 校正即可，无需重取。
                Gallery._isDeepPaged = () => folderLoadOffset > FOLDER_FETCH_BATCH;

                // ★ 增量扫描：每完成一个文件夹立即收到推送（大库事件上万，DOM 更新做节流合并）
                let _batchPending = false;
                let _batchRoot = null;
                let _batchTotal = 0;
                let _batchThumb = 0;
                window.runtime.EventsOn('scan:batch', (data) => {
                    const batchRoot = (data.rootPath || '').replace(/\\/g, '/');
                    const count = data.count || 0;
                    if (count === 0) return;

                    console.log('[Gallery] scan:batch root=' + batchRoot + ' folder=' + (data.folder || '(root)') + ' count=' + count + ' totalSoFar=' + data.totalSoFar);

                    // ★ 轻量更新侧栏计数（200ms 内合并为一次 DOM 更新，避免洪泛卡死 UI/轮询）
                    _batchRoot = batchRoot;
                    _batchTotal = data.totalSoFar || 0;
                    _batchThumb = data.thumbCount || 0;
                    if (_batchPending) return;
                    _batchPending = true;
                    setTimeout(() => {
                        _batchPending = false;
                        if (_batchRoot && typeof Sidebar !== 'undefined' && Sidebar._updateFolderCounts) {
                            Sidebar._updateFolderCounts(_batchRoot, _batchTotal, _batchThumb);
                        } else if (typeof Sidebar !== 'undefined' && Sidebar._updateSingleFolderCount) {
                            Sidebar._updateSingleFolderCount(_batchRoot);
                        } else if (typeof Sidebar !== 'undefined' && Sidebar.refreshFolderTree) {
                            Sidebar.refreshFolderTree();
                        }
                    }, 200);

                    // ★ 流式补图：当前打开的文件夹属于正在扫描的根目录时，边扫边增量追加，
                    //   而不是等 scan:complete 才一次性刷新（否则导入中打开子文件夹要等很久）。
                    if (currentFolderFilter) {
                        const curNorm = currentFolderFilter.replace(/\\/g, '/');
                        if (curNorm === batchRoot || curNorm.startsWith(batchRoot + '/')) {
                            _scheduleScanStreaming();
                        }
                    }
                });

                // ★ 即席扫描：点开子文件夹时后端立即只扫这一个文件夹并回传计数，更新侧栏该节点
                window.runtime.EventsOn('folder:count', (data) => {
                    const fp = (data.folderPath || '').replace(/\\/g, '/');
                    if (!fp) return;
                    if (typeof Sidebar !== 'undefined' && Sidebar._updateSingleFolderCount) {
                        Sidebar._updateSingleFolderCount(fp);
                    }
                });

                // ★ 扫描开始事件：显示扫描状态
                window.runtime.EventsOn('scan:start', (data) => {
                    const rootPath = (data.rootPath || '').replace(/\\/g, '/');
                    console.log('[Gallery] scan:start root=' + rootPath);
                    if (rootPath) _activeScanRoots.add(rootPath);
                    _bgOpScanning = true;
                    updateBgOpStatus();
                    showScanningPlaceholder();
                    // ★ 轻量更新侧栏显示新添加的文件夹
                    if (typeof Sidebar !== 'undefined' && Sidebar._updateSingleFolderCount) {
                        Sidebar._updateSingleFolderCount(rootPath);
                    } else if (typeof Sidebar !== 'undefined' && Sidebar.refreshFolderTree) {
                        Sidebar.refreshFolderTree();
                    }
                });

                // ★ 文件夹添加事件：新文件夹立即出现在侧边栏
                window.runtime.EventsOn('folder:added', (data) => {
                    const rootPath = (data.rootPath || '').replace(/\\/g, '/');
                    console.log('[Gallery] folder:added root=' + rootPath);
                    if (typeof Sidebar !== 'undefined' && Sidebar._updateSingleFolderCount) {
                        Sidebar._updateSingleFolderCount(rootPath);
                    } else if (typeof Sidebar !== 'undefined' && Sidebar.refreshFolderTree) {
                        Sidebar.refreshFolderTree();
                    }
                });

                // ★ 后台操作状态：自动预生成缩略图期间显示进度。
                //   thumb:progress 每生成一张节流触发一次，作为查询 GetPreGenStatus 的
                //   起点；运行中 pollBgOpPregen 自续轮询，直到 running=false 自动隐藏。
                window.runtime.EventsOn('thumb:progress', () => {
                    if (typeof WailsBridge === 'undefined' || !WailsBridge.isWails()) return;
                    const now = Date.now();
                    if (now - _bgOpPregenQueryAt < 2000) { pollBgOpPregen(); return; }
                    _bgOpPregenQueryAt = now;
                    WailsBridge.getPreGenStatus().then((st) => {
                        _bgOpPregenStatus = st;
                        updateBgOpStatus();
                        if (st && (st.running || st.autoRunning)) pollBgOpPregen();
                    }).catch(() => {});
                });
            }
        } catch (e) {
            console.warn('[Gallery] 注册扫描完成事件失败:', e);
        }

        // 监听标签变更事件，刷新画廊中的标签显示
        // ★ 修复：标签操作 + 标签树刷新会连续派发多次 tags-changed，
        //   每次都会触发全量 render()（含全图数组去重），大图库下明显卡顿。
        //   用防抖合并到一次渲染。
        let _tagRenderTimer = null;
        window.addEventListener('tags-changed', () => {
            clearTimeout(_tagRenderTimer);
            _tagRenderTimer = setTimeout(() => render(), 80);
        });

        // ★ 详情面板增删收藏后：同步收藏缓存并轻量重绘（防抖合并）
        let _favRenderTimer = null;
        window.addEventListener('favorites-changed', () => {
            favoriteCacheDirty = true;
            clearTimeout(_favRenderTimer);
            _favRenderTimer = setTimeout(() => render(), 80);
        });
    }

    function bindEvents() {
        // 布局下拉：按钮切换菜单
        layoutDropdownBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            layoutDropdownMenu.classList.toggle('open');
        });
        // 点击菜单外部关闭
        document.addEventListener('click', () => {
            layoutDropdownMenu.classList.remove('open');
        });
        // 菜单选项点击
        layoutBtns.forEach(opt => {
            opt.addEventListener('click', () => {
                const newLayout = opt.dataset.layout;
                if (newLayout !== currentLayout) {
                    masonryLayoutVersion = 0; // 布局切换 → 强制重算
                    pinterestLayoutVersion = 0;
                    listLayoutVersion = 0;
                    renderedRange = { start: -1, end: -1 }; // ★ 强制全量重建
                }
                currentLayout = newLayout;
                // 更新下拉按钮图标
                if (layoutDropdownIcon) {
                    layoutDropdownIcon.className = 'icon icon-' + newLayout;
                    // 清除 initIcons() 设置的旧内联背景图，让 CSS 类生效
                    layoutDropdownIcon.style.backgroundImage = '';
                }
                // 更新菜单选中态
                layoutBtns.forEach(b => b.classList.toggle('active', b.dataset.layout === newLayout));
                if (typeof Storage !== 'undefined' && Storage.setSetting) {
                    Storage.setSetting('galleryLayout', newLayout);
                }
                render();
            });
        });

        thumbnailSlider.addEventListener('input', () => {
            thumbnailSize = parseInt(thumbnailSlider.value);
            thumbnailSizeValue.textContent = thumbnailSize + 'px';
            updateGridColumns();
            masonryLayoutVersion = 0; // 行高变化 → 重算瀑布流布局
            pinterestLayoutVersion = 0; // 缩略图大小变化 → 重算竖版瀑布流布局
            listLayoutVersion = 0; // 缩略图大小变化 → 重算列表布局
            // 强制 grid 全量重建，否则 renderGrid 的滞回守卫会因为 scrollTop 未变而跳过渲染
            if (currentLayout === 'grid') {
                renderedRange = { start: -1, end: -1 };
            }
            if (typeof Storage !== 'undefined' && Storage.setSetting) {
                Storage.setSetting('thumbnailSize', thumbnailSize);
            }
            render();
        });

        sortSelect.addEventListener('change', () => {
            sortOrder = sortSelect.value;
            if (typeof Storage !== 'undefined' && Storage.setSetting) {
                Storage.setSetting('sortOrder', sortOrder);
            }

            // ★ 服务端路径：排序切换后需从后端重新拉取，否则只有已加载的部分参与排序
            if (currentFolderFilter && importedRoots.some(r => {
                const rootId = (r.rootId || '').replace(/\\/g, '/');
                const folderNorm = (currentFolderFilter || '').replace(/\\/g, '/');
                return folderNorm === rootId || folderNorm.startsWith(rootId + '/');
            })) {
                // 清空已加载的服务端数据，重置偏移量，重新加载
                images = images.filter(img => !img._fromServer);
                invalidatePathIndex();
                folderLoadOffset = 0;
                folderLoadTotal = 0;
                delete folderCacheMeta[(currentFolderFilter || '').replace(/\\/g, '/')];
                filterByFolder(currentFolderFilter, null, { forceRefresh: false });
                return;
            }

            sortImages();
            render();
        });

        if (btnShowPromptCount) {
            btnShowPromptCount.addEventListener('click', togglePromptCount);
        }

        if (btnInertiaToggle) {
            btnInertiaToggle.addEventListener('click', toggleInertia);
        }

        // ★ 惯性参数设置按钮（惯性按钮右侧的小齿轮）
        const btnInertiaSettings = document.getElementById('btnInertiaSettings');
        if (btnInertiaSettings) {
            btnInertiaSettings.addEventListener('click', (e) => {
                const r = btnInertiaSettings.getBoundingClientRect();
                _showInertiaDialog();
            });
        }

        // 滚动：每帧立即更新虚拟滚动，Observer 重连在滚动停止后的下一个宏任务执行
        let _scrollRafPending = false;
        let _observerDebounceTimer = null;
        let _lastAbortAt = 0;

        galleryScroll.addEventListener('scroll', () => {
            const newScrollTop = galleryScroll.scrollTop;
            // 记录滚动方向（供加载调度做方向性预加载）
            if (newScrollTop > scrollTop + 0.5) _scrollDir = 1;
            else if (newScrollTop < scrollTop - 0.5) _scrollDir = -1;
            scrollTop = newScrollTop;
            containerHeight = galleryScroll.clientHeight;

            // ★ 惯性滚动中：消耗一次性令牌，不取消动画
            if (_inertiaScrolling) {
                _inertiaScrolling = false;
            } else if (_inertiaId) {
                // 非惯性触发的 scroll（手动拖滚动条等）→ 取消惯性动画
                cancelAnimationFrame(_inertiaId);
                _inertiaId = null;
                _inertiaV = 0;
            }

            _isScrolling = true;
            // ★ 急停加速补载：惯性滑行减速到低速段（速度 < 封顶的 20%）时，
            //   提前从"滚动中只喂视窗"（tight）切回正常预取窗口——人眼在慢速
            //   滑行段已经开始看清内容，等完全停止 150ms 才开窗必然看到黑框。
            //   高速段仍收紧，避免"滚动一路加载过来"挤占 6 连接池。
            const inertiaCoastingSlow = _inertiaId !== null &&
                Math.abs(_inertiaV) < (40 + _inertiaPower) * 0.2;
            if (!inertiaCoastingSlow) {
                _thumbScrollBurst = true;
            }

            // ★ 滚动时冻结卡片 transition，减少样式重算
            if (!galleryGrid.classList.contains('is-scrolling')) {
                galleryGrid.classList.add('is-scrolling');
            }

            // ★ 每帧只触发一次虚拟滚动更新（rAF 合并同一帧内多次 scroll 事件）
            if (!_scrollRafPending) {
                _scrollRafPending = true;
                requestAnimationFrame(() => {
                    _scrollRafPending = false;
                    if (currentLayout === 'grid' || currentLayout === 'masonry' || currentLayout === 'pinterest' || currentLayout === 'list') {
                        updateVirtualScroll();
                    }
                    // ★ 视窗优先（限流）：滚动中定期把已进入视窗的缩略图立刻发起来，
                    //   并中止已滚出视窗的在途请求，把连接槽让给当前视窗内的图。
                    const now = performance.now();
                    if (now - _lastAbortAt > 250) {
                        _lastAbortAt = now;
                        _resumeImageObserver();
                        _abortOutOfViewportLoads();
                    }
                    checkLoadMoreOnScroll(true);
                });
            }

            // ★ Observer 重连和底部加载：滚动真正停止后再执行，避免拖动滚动条时改变 scrollHeight
            if (_observerDebounceTimer) clearTimeout(_observerDebounceTimer);
            _observerDebounceTimer = setTimeout(() => {
                _isScrolling = false;
                _observerDebounceTimer = null;
                galleryGrid.classList.remove('is-scrolling');
                _thumbScrollBurst = false; // ★ 滚动停止：恢复预取，补上视窗外的图
                _resumeImageObserver();
                checkLoadMoreOnScroll();
            }, 150);
        });

        // ★ 惯性滚动：油门+匀速巡航——每格滚轮立即建立/维持速度（即时响应，
        //   类似中键拖动的连续匀速感），连续滚动时速度维持在油门线附近；
        //   停止输入后按两段式曲线滑停（前段近匀速 + 末段线性收敛，见 _tick）。
        //   注：渲染层的逐帧卡顿已由增量虚拟滚动修复，主线程接管滚动不再掉帧。
        galleryScroll.addEventListener('wheel', (e) => {
            if (!_inertiaEnabled) return;
            if (e.buttons === 1) return;
            e.preventDefault();

            // 油门：每格滚轮的速度增量。deltaMode=1（行）按 ~40px/行 归一。
            const rawDelta = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
            const now = performance.now();

            // 反向输入立即换向：到底/顶时的反向滚轮不被残留速度吞掉
            if (_inertiaV !== 0 && Math.sign(rawDelta) !== Math.sign(_inertiaV)) {
                const atBottom = galleryScroll.scrollTop + galleryScroll.clientHeight >= galleryScroll.scrollHeight - 1;
                const atTop = galleryScroll.scrollTop <= 0;
                if ((rawDelta < 0 && atBottom) || (rawDelta > 0 && atTop)) {
                    _inertiaV = 0;
                    _analogRate = 0;
                }
            }

            if (_inertiaAnalog) {
                // ★ 无级模式：用事件间隔估计滚动速率（EMA 平滑），速度连续跟手速。
                //   无旁路、无停顿：任何滚轮输入都进引擎，全程连续。
                const dt = _analogLastWheelTime ? now - _analogLastWheelTime : Infinity;
                _analogLastWheelTime = now;
                // 间隔截断到 250ms：长间隔单格不把速率稀释到 0（小滑行而非停摆）
                const instant = rawDelta / Math.min(Math.max(dt, 1), 250); // px/ms
                if (!_inertiaId) {
                    // ★ 起步：只播种速率（目标速度从第一格起就正确，无暖机问题），
                    //   速度本身从 0 沿加速斜坡追上去——逐步加速，无阶跃突跳
                    _analogRate = instant;
                    _analogAccum = 0;
                    _lastFrameTime = now;
                    _inertiaId = requestAnimationFrame(_tick);
                    return;
                }
                if (_analogRate !== 0 && Math.sign(instant) !== Math.sign(_analogRate)) {
                    // ★ 反向输入直接换向（不经 EMA 渐变）：刹车跟手
                    _analogRate = instant;
                    _analogAccum = 0; // 换向后丢弃旧方向的亚像素余量
                } else {
                    _analogRate = _analogRate * (1 - ANALOG_EMA) + instant * ANALOG_EMA;
                }
                return;
            }

            const gain = 0.06 + (_inertiaPower / 100) * 1.2;
            const delta = rawDelta * gain;

            // 速度上限：力度 0 → 40px/帧，100 → 140px/帧（连击封顶，防止失控）
            const maxV = 40 + _inertiaPower;
            _inertiaV += delta;
            _inertiaV = Math.max(-maxV, Math.min(maxV, _inertiaV));

            if (!_inertiaId) {
                _lastFrameTime = now;
                _inertiaId = requestAnimationFrame(_tick);
            }
        }, { passive: false });

        // ★ 拖拽滚动：按住左键拖拽空白区域丝滑滚动
        galleryScroll.addEventListener('pointerdown', (e) => {
            // 只在左键、非卡片区域触发
            if (e.button !== 0) return;
            if (e.target.closest('.image-card')) return;
            if (e.target.closest('button, a, input, textarea, select')) return;

            _dragScroll.active = true;
            _dragScroll.pointerId = e.pointerId;
            _dragScroll.startY = e.clientY;
            _dragScroll.startScroll = galleryScroll.scrollTop;
            _dragScroll.lastY = e.clientY;
            _dragScroll.lastTime = performance.now();
            _dragScroll.velocity = 0;
            cancelAnimationFrame(_dragScroll.rafId);

            galleryScroll.setPointerCapture(e.pointerId);
            galleryScroll.style.cursor = 'grabbing';
            galleryScroll.style.userSelect = 'none';
            e.preventDefault();
        });

        galleryScroll.addEventListener('pointermove', (e) => {
            if (!_dragScroll.active || e.pointerId !== _dragScroll.pointerId) return;

            const dy = e.clientY - _dragScroll.startY;
            const now = performance.now();
            const dt = now - _dragScroll.lastTime;
            if (dt > 0) {
                _dragScroll.velocity = (e.clientY - _dragScroll.lastY) / dt;
            }
            _dragScroll.lastY = e.clientY;
            _dragScroll.lastTime = now;

            galleryScroll.scrollTop = _dragScroll.startScroll - dy;
        });

        function _endDragScroll() {
            if (!_dragScroll.active) return;
            _dragScroll.active = false;
            galleryScroll.style.cursor = '';
            galleryScroll.style.userSelect = '';

            // 惯性滑行（原始手感：固定摩擦衰减）
            const v = _dragScroll.velocity;
            if (Math.abs(v) > 0.1) {
                const friction = 0.92;
                let vel = v * 16; // 转为每帧速度
                function glide() {
                    vel *= friction;
                    const prevScrollTop = galleryScroll.scrollTop;
                    galleryScroll.scrollBy(0, -vel);
                    const newScrollTop = galleryScroll.scrollTop;
                    // ★ 边界停止：到顶/底时立即结束滑行，避免空转抖动
                    if (Math.abs(vel) <= 0.3 || Math.abs(newScrollTop - prevScrollTop) < 0.5) {
                        return;
                    }
                    _dragScroll.rafId = requestAnimationFrame(glide);
                }
                _dragScroll.rafId = requestAnimationFrame(glide);
            }
        }

        galleryScroll.addEventListener('pointerup', (e) => {
            if (e.pointerId !== _dragScroll.pointerId) return;
            _endDragScroll();
        });

        galleryScroll.addEventListener('pointerleave', (e) => {
            if (e.pointerId !== _dragScroll.pointerId) return;
            _endDragScroll();
        });

        galleryScroll.addEventListener('lostpointercapture', () => {
            _endDragScroll();
        });

        document.addEventListener('keydown', (e) => {
            if (e.ctrlKey && e.key === 'a') {
                // 焦点在输入框内 → 放行浏览器默认全选行为
                const el = document.activeElement;
                if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
                e.preventDefault();
                selectAll();
            }
            if (e.key === 'Escape' && !isEditMode) {
                // 编辑模式下由 app.js 的全局 Esc 监听器统一退出，避免双路径重复清理
                clearSelection();
            }
        });

        // 全局点击关闭标签下拉菜单
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.card-tag-dropdown') && !e.target.closest('.tag-btn')) {
                document.querySelectorAll('.card-tag-dropdown.show').forEach(d => {
                    d.classList.remove('show');
                });
            }
        });

        // resize → masonry 布局重算
        let resizeDebounce = 0;
        window.addEventListener('resize', () => {
            clearTimeout(resizeDebounce);
            resizeDebounce = setTimeout(() => {
                if (currentLayout === 'masonry') {
                    masonryLayoutVersion = 0; // 强制重算
                    render();
                } else if (currentLayout === 'pinterest') {
                    pinterestLayoutVersion = 0;
                    render();
                } else if (currentLayout === 'list') {
                    listLayoutVersion = 0;
                    render();
                }
            }, 150);
        });
    }

    async function togglePromptCount() {
        showPromptCount = !showPromptCount;
        if (typeof Storage !== 'undefined' && Storage.setSetting) {
            Storage.setSetting('showPromptCount', showPromptCount);
        }
        if (btnShowPromptCount) {
            btnShowPromptCount.classList.toggle('active', showPromptCount);
        }
        if (!showPromptCount) {
            promptCountMap = {};
        }
        renderedRange = { start: -1, end: -1 };
        render();
    }

    function toggleInertia() {
        _inertiaEnabled = !_inertiaEnabled;
        if (typeof Storage !== 'undefined' && Storage.setSetting) {
            Storage.setSetting('inertiaEnabled', _inertiaEnabled);
        }
        if (btnInertiaToggle) {
            btnInertiaToggle.classList.toggle('active', _inertiaEnabled);
        }
        // 关闭时取消正在运行的惯性动画
        if (!_inertiaEnabled && _inertiaId) {
            cancelAnimationFrame(_inertiaId);
            _inertiaId = null;
            _inertiaV = 0;
            _inertiaScrolling = false;
        }
    }

    async function getPromptCount(imagePath) {
        if (promptCountMap.hasOwnProperty(imagePath)) {
            return promptCountMap[imagePath];
        }
        try {
            const versions = await Storage.getPromptVersions(imagePath);
            promptCountMap[imagePath] = versions.length;
            return versions.length;
        } catch (e) {
            return 0;
        }
    }

    function initIntersectionObserver() {
        // rootMargin：预取窗口 = 视窗前后各 50 行（用户定版，与 DOM 缓冲对齐）。
        // ★ 预取量大（50 行 × 列数），靠 fetchpriority=low + 滚动中收紧
        //   （tight）保证不挤占视窗内加载；新文件夹按需生成的排队由
        //   "滚动中不预取"机制自然摊开。
        function _getPreloadMargin() {
            const m = Math.max(prefetchPx(), 3200);
            return `${m}px 0px ${m}px`;
        }

        function _createObserver() {
            const margin = _getPreloadMargin();
            return new IntersectionObserver((entries) => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue;
                    const img = entry.target;
                    // ★ 滚动中不预取：卡片滚过预取边界时不应立刻发请求。
                    //   unobserve 以便滚动停止后重新观察并立即触发一次回调。
                    if (_thumbScrollBurst) { intersectionObserver.unobserve(img); continue; }
                    // 统一走 _startThumbLoad：清 _deferred 标志、武装超时兜底
                    if (img.dataset.src) _startThumbLoad(img);
                    else intersectionObserver.unobserve(img);
                }
            }, {
                root: galleryScroll,
                rootMargin: margin,
                threshold: 0
            });
        }

        intersectionObserver = _createObserver();

        // 缩略图大小变化时重建 observer（rootMargin 需跟着变）
        window._rebuildImageObserver = function() {
            if (intersectionObserver) intersectionObserver.disconnect();
            intersectionObserver = _createObserver();
            galleryGrid.querySelectorAll('img[data-src]').forEach(img => {
                intersectionObserver.observe(img);
            });
        };
    }

    function _pauseImageObserver() {
        // 故意留空：不再 disconnect
    }

    /**
     * 滚动停止后（以及滚动中节流调用）：把待加载的缩略图按当前视窗位置重新分派——
     * 视窗内的立即赋 src，近处的交给 Observer 预取。
     * ★ 原来是"视窗下方 4 屏内直接加载"，会把滚动路径上的图一次性全拉起来。
     */
    function _resumeImageObserver() {
        const win = _thumbLoadWindow();
        const pending = galleryGrid.querySelectorAll('img[data-src]');
        // ★ 两遍派发：先立即加载窗口（视窗内），再预取区——并发预算腾出名额时
        //   保证视窗内的图优先拿到，不会被 DOM 顺序靠前的预取图抢走名额
        const immediate = [];
        const deferredImgs = [];
        for (const img of pending) {
            const r = img.getBoundingClientRect();
            if (!win || (r.bottom >= win.top && r.top <= win.bottom)) immediate.push(img);
            else deferredImgs.push(img);
        }
        for (const img of immediate) _dispatchThumb(img, win);
        for (const img of deferredImgs) _dispatchThumb(img, win);
        // ★ 重试耗尽的失败卡（"Load failed"）：重新进入立即加载窗口时就地重置
        //   并重新调度——不再单纯依赖 thumb:progress 自愈事件。压测中冷区
        //   超时风暴会批量烧光 5 次重试，只靠自愈会留下成片黑框。
        galleryGrid.querySelectorAll('.image-card .img-error').forEach(errDiv => {
            const img = errDiv.parentNode && errDiv.parentNode.querySelector('img');
            if (!img || img.dataset.src) return;
            const r = img.getBoundingClientRect();
            if (!win || r.bottom < win.top || r.top > win.bottom) return;
            const card = img.closest('.image-card');
            const baseUrl = (card && card._thumbUrl) || (img.src || '').replace(/[&?]_r=[^&]*/g, '');
            if (!baseUrl) return;
            img.dataset.retryCount = '0'; // 重新进入窗口：重置普通重试计数
            errDiv.remove();
            img.style.display = img.dataset.prevDisplay || '';
            delete img.dataset.prevDisplay;
            img.classList.add('loading');
            _queueThumbLoad(img, baseUrl);
        });
    }

    /**
     * ★ 惯性滚动引擎 — 油门+滑行：每帧按固定摩擦衰减（按帧时长归一，
     *   120Hz 高刷屏上滑行时长与 60fps 一致）
     */
    function _tick(now) {
        const deltaTime = now - _lastFrameTime;
        _lastFrameTime = now;

        // ★ 无级模式：目标速度 = 平滑速率 × 增益（力度 0→0.5，100→1.25），
        //   当前速度渐近追踪（连续加减速，无逐格台阶）；跟手优先——
        //   停手后速率快速缓降 + 加强摩擦，滑行短促即停
        const analogTracking = _inertiaAnalog && _analogLastWheelTime !== 0 &&
            (now - _analogLastWheelTime) < ANALOG_HOLD_MS;
        if (analogTracking) {
            const analogMaxV = 40 + _inertiaPower;
            // ★ 增益对齐原生节奏：以 200ms/格 正常滚动（≈600px/s）时目标速度
            //   与原生滚动相当，无"拖刹车"感；力度只向上增强
            const gain = 0.9 + (_inertiaPower / 100) * 0.6;
            let targetV = _analogRate * 16.7 * gain;
            const sinceWheel = now - _analogLastWheelTime;
            // ★ 低速下限：慢滚（两格间隔 200-300ms）的瞬时速率天然很小，
            //   若不加下限，目标速度会贴着停止阈值导致"滚了但几乎不动"。
            //   下限只在输入新鲜（150ms 内有过滚轮）时生效，停手后不封底。
            const minTrack = 1.5 + _inertiaPower * 0.03;
            if (sinceWheel <= 150 && Math.abs(targetV) < minTrack) {
                targetV = (targetV < 0 ? -1 : 1) * minTrack;
            }
            targetV = Math.max(-analogMaxV, Math.min(analogMaxV, targetV));
            // ★ 非对称追踪：加速温和（150ms 斜坡，起步平滑无突跳）、
            //   减速快（90ms，刹车跟手）
            const trackMs = Math.abs(targetV) > Math.abs(_inertiaV) ? ANALOG_ACCEL_MS : ANALOG_TRACK_MS;
            _inertiaV += (targetV - _inertiaV) * Math.min(1, deltaTime / trackMs);
            // ★ 停手后的缓降（跟手优先）：半衰期 90ms，目标速度迅速归零；
            //   慢滚间隔（≤250ms 截断）内衰减可控，不会把速率压垮。
            if (sinceWheel > 100) {
                _analogRate *= Math.pow(0.5, deltaTime / 90);
            }
        } else {
            _analogRate = 0;
        }

        // ★ 停止判定：
        //   - 油门模式：速度低于阈值即停（原行为）。
        //   - 无级模式：追踪中目标仍有速度时绝不停（起步斜坡期间 v 从 0 爬升，
        //     必然低于阈值——此处停机会把引擎扼杀在起步帧，表现为"微微抖动
        //     无法启动"）；目标归零后由摩擦把 v 压到阈值再停。
        const analogTargetAlive = analogTracking && Math.abs(_analogRate) > 0.01;
        if (Math.abs(_inertiaV) < INERTIA_MIN_V && !analogTargetAlive) {
            _inertiaV = 0;
            _inertiaId = null;
            _inertiaScrolling = false;
            return;
        }

        // ★ 亚像素累加：低速爬行时 v 可能 < 1px/帧，scrollBy 因像素取整
        //   不产生位移，还会被下方边界检查误判为"到顶/底"而停机。
        //   位移跨帧累加，凑满整数像素才真正滚动。
        if (_inertiaAnalog) {
            _analogAccum += _inertiaV;
            const step = Math.trunc(_analogAccum);
            if (step !== 0) {
                _analogAccum -= step;
                // ★ 一次性令牌：保护本次 scrollBy 触发的 scroll 事件不被取消
                const prevScrollTop = galleryScroll.scrollTop;
                _inertiaScrolling = true;
                galleryScroll.scrollBy(0, step);

                // ★ 边界停止：仅在实际位移需求 ≥1px 却被挡住时判定（真到顶/底）。
                //   亚像素累计帧（step 可能只有 1px）不算边界。
                if (Math.abs(galleryScroll.scrollTop - prevScrollTop) < 0.5 && Math.abs(step) >= 1) {
                    _inertiaV = 0;
                    _analogAccum = 0;
                    _inertiaId = null;
                    _inertiaScrolling = false;
                    return;
                }
            }
        } else {
            // ★ 一次性令牌：保护本次 scrollBy 触发的 scroll 事件不被取消
            const prevScrollTop = galleryScroll.scrollTop;
            _inertiaScrolling = true;
            galleryScroll.scrollBy(0, _inertiaV);

            // ★ 边界停止：scrollBy 未实际改变 scrollTop（已到顶/底），立即归零速度
            //   否则惯性引擎会空转，_inertiaV 缓慢衰减期间用户的反向 wheel 输入被吞掉
            if (Math.abs(galleryScroll.scrollTop - prevScrollTop) < 0.5) {
                _inertiaV = 0;
                _inertiaId = null;
                _inertiaScrolling = false;
                return;
            }
        }

        // 固定摩擦（帧时长归一）：松手后自然滑停，无"滚动中/松手后"双曲线
        // ★ 无级模式追踪期间由目标速度主导，不叠摩擦（否则稳态速度被拉低）；
        //   窗口结束后用加强摩擦（ANALOG_FRICTION）短促滑停——刹车跟手
        if (!analogTracking) {
            const friction = _inertiaAnalog ? ANALOG_FRICTION : INERTIA_FRICTION;
            _inertiaV *= Math.pow(friction, deltaTime / 16.7);
        }

        // 继续下一帧
        _inertiaId = requestAnimationFrame(_tick);
    }

    /**
     * ★ 惯性滚动"滑行力度"调节（0-100 任意整数：滑杆 + 手动输入框双向同步）。
     *   由惯性按钮右侧的设置按钮打开（原右键交互已移除）。
     */
    function _showInertiaDialog() {
        const overlay = document.getElementById('modalOverlay');
        const content = document.getElementById('modalContent');

        const t = (typeof I18n !== 'undefined' ? I18n.t : (s) => s);

        content.innerHTML = `
            <div class="settings-dialog">
                <h2>${t('inertia.title')}</h2>
                <div class="inertia-params">
                    <label style="grid-column:1/-1;display:flex;flex-direction:row;align-items:center;gap:10px;">
                        <span style="white-space:nowrap;">${t('inertia.power')}</span>
                        <input type="range" id="ipPower" min="0" max="100" step="1" value="${_inertiaPower}" class="ip-power-slider" style="flex:1;">
                        <input type="number" id="ipPowerNum" min="0" max="100" step="1" value="${_inertiaPower}" class="ip-power-num">
                    </label>
                    <div style="grid-column:1/-1;font-size:11px;color:var(--text-muted,#888);margin-top:2px;">${t('inertia.power_hint')}</div>
                    <label style="grid-column:1/-1;display:flex;flex-direction:row;align-items:center;gap:8px;margin-top:8px;cursor:pointer;">
                        <input type="checkbox" id="ipAnalog" ${_inertiaAnalog ? 'checked' : ''} style="width:auto;padding:0;margin:0;flex:none;accent-color:var(--accent);">
                        <span style="white-space:nowrap;font-size:13px;color:var(--text-primary);">${t('inertia.analog')}</span>
                    </label>
                    <div style="grid-column:1/-1;font-size:11px;color:var(--text-muted,#888);margin-top:2px;">${t('inertia.analog_hint')}</div>
                </div>
            </div>
            <div class="modal-actions">
                <button id="btnApplyInertia" class="btn-primary">${t('inertia.apply')}</button>
                <button id="btnCloseInertia" class="btn-secondary">${t('inertia.cancel')}</button>
            </div>
        `;

        // ★ 弹窗使用遮罩默认居中布局（与其他设置弹窗一致）。
        //   不要对面板做 fixed 定位：modal-actions 在 .settings-dialog 之外，
        //   分别定位会造成"面板与按钮漂移错位"。
        overlay.style.display = 'flex';

        const close = () => { overlay.style.display = 'none'; };

        document.getElementById('btnCloseInertia').addEventListener('click', close);
        // 覆盖式赋值：同一时刻只有一个对话框使用 overlay，避免每次打开都叠加监听器
        overlay.onclick = (e) => {
        if (e.target === overlay) close();
        };

        const slider = document.getElementById('ipPower');
        const numInput = document.getElementById('ipPowerNum');
        const clampPower = (v) => Math.max(0, Math.min(100, Math.round(parseInt(v, 10) || 0)));
        // 滑杆 → 数字框
        slider.addEventListener('input', () => {
            numInput.value = slider.value;
        });
        // 数字框 → 滑杆（手动输入任意 0-100 整数）
        numInput.addEventListener('input', () => {
            const v = clampPower(numInput.value);
            if (numInput.value !== '' && String(v) !== String(parseInt(numInput.value, 10))) numInput.value = v;
            slider.value = v;
        });

        document.getElementById('btnApplyInertia').addEventListener('click', () => {
            _inertiaPower = clampPower(numInput.value || slider.value);
            // ★ 无级滚动开关：切换时清掉速率估计状态，避免残留速度混入新模式
            const analogOn = document.getElementById('ipAnalog').checked;
            if (analogOn !== _inertiaAnalog) {
                _analogRate = 0;
                _analogLastWheelTime = 0;
            }
            _inertiaAnalog = analogOn;
            // ★ 持久化
            if (typeof Storage !== 'undefined' && Storage.setSetting) {
                Storage.setSetting('inertiaPower', _inertiaPower);
                Storage.setSetting('inertiaAnalog', _inertiaAnalog);
            }
            close();
        });
    }

    /**
     * ★ 视窗优先：中止视口外正在传输中的图片请求，释放 HTTP 连接槽。
     *   视口内已在加载的图片不受影响，保证用户当前看到的内容不闪烁。
     *   缓冲带 = 预取深度（前后各 50 行）+ 视窗本身，必须大于预取深度，
     *   否则深预取的在途请求会被下一次滚动误杀，预加载永远到不了"提前就位"。
     */
    function _abortOutOfViewportLoads() {
        const galleryRect = galleryScroll.getBoundingClientRect();
        // ★ 缓冲带必须大于预取深度（前后各 50 行 + 视窗本身），否则深预取的
        //   在途请求会被下一次滚动误杀，预加载永远到不了"提前就位"
        const buffer = prefetchPx() + galleryRect.height;
        const viewTop = galleryRect.top - buffer;
        const viewBottom = galleryRect.bottom + buffer;

        const loadingImgs = galleryGrid.querySelectorAll('img[src]:not([src=""])');
        for (const img of loadingImgs) {
            // 跳过已完成加载的图片（naturalWidth > 0 表示已解码完成）
            if (img.complete && img.naturalWidth > 0) continue;
            const rect = img.getBoundingClientRect();
            if (rect.bottom >= viewTop && rect.top <= viewBottom) continue;
            _deferThumbLoad(img);
        }
    }

    /**
     * ★ 已由"视窗优先加载调度"取代（见 _queueThumbLoad / _flushThumbLoads / IntersectionObserver）。
     *   原来这里用 new Image() 并发预取 10 个（共 12 个连接），会把视窗内图片的连接槽挤掉；
     *   现在预取统一由 observer 的 1 屏 rootMargin 承担，且严格排在视窗内图片之后。
     */
    function _prewarmThumbnails(displayImages, currentStart, currentEnd) {
        return;
    }



    /**
     * 按需加载指定文件夹路径下的所有图片
     * 遍历 filteredImages（已按 currentFolderFilter 过滤），
     * 为其中未加载的图片创建 ObjectURL
     * @param {stream} folderPath - 文件夹路径（用于进度回调）
     * @param {Array} targetImages - 要加载的图片数组（默认 filteredImages）
     * @returns {Promise<Array>} 加载完成后的图片数组
     */
    async function lazyLoadFolder(folderPath, targetImages) {
        const imgs = targetImages || (isFilteringActive ? filteredImages : images);
        const unloaded = imgs.filter(img => !img._loaded && img.file);
        
        if (unloaded.length === 0) {
            // 都已加载，直接返回
            return imgs;
        }

        showLoading(true);

        const BATCH_SIZE = getOptimalBatchSize();

        for (let i = 0; i < unloaded.length; i += BATCH_SIZE) {
            const batch = unloaded.slice(i, i + BATCH_SIZE);
            
            // 使用 setTimeout 让出主线程，避免卡顿
            await new Promise(resolve => setTimeout(resolve, 0));

            for (const img of batch) {
                try {
                    const objectUrl = URL.createObjectURL(img.file);
                    img.url = objectUrl;
                    img.thumbnailUrl = objectUrl;
                    img._loaded = true;
                } catch (err) {
                    console.warn('[Gallery] 创建 ObjectURL 失败:', img.name, err);
                }

            }

        }

        showLoading(false);

        return imgs;
    }

    // ==================== 从后端加载图片 ====================

    /**
     * 从后端 API 加载图片列表
     * Go 后端扫描文件系统后，前端通过此方法获取图片数据
     * 图片通过 /image/{id} URL 直接显示，无需创建 ObjectURL
     * @param {string} folderPath - 可选，按文件夹过滤
     * @returns {Promise<Array>} 图片列表
     */
    // ★ Bug 4b: 缓存 httpBaseURL，避免每次加载都重新获取
    let cachedHttpBaseURL = '';
    let cachedThumbBaseURL2 = ''; // 缩略图第二 origin（每 origin 独立 6 连接池，轮询分流）
    let cachedImageBaseURL = ''; // ★ 原图独立 origin
    let cachedThumbGen = 0;

    // ★ 复用 WailsBridge 启动时预热的 baseURL，避免重复 RPC 与重试循环
    async function ensureBaseURLs() {
        if (typeof WailsBridge === 'undefined' || !WailsBridge.isWails()) return;
        if (!cachedHttpBaseURL) {
            cachedHttpBaseURL = WailsBridge._httpBaseURL || '';
            if (!cachedHttpBaseURL) {
                try { cachedHttpBaseURL = await WailsBridge.getHTTPBaseURL(); } catch (e) {}
            }
        }
        if (!cachedThumbBaseURL2) {
            cachedThumbBaseURL2 = WailsBridge._httpBaseURL2 || '';
            if (!cachedThumbBaseURL2) {
                try { cachedThumbBaseURL2 = await WailsBridge.getThumbBaseURL2(); } catch (e) {}
            }
        }
        if (!cachedImageBaseURL) {
            cachedImageBaseURL = WailsBridge._imageBaseURL || '';
            if (!cachedImageBaseURL) {
                try { cachedImageBaseURL = await WailsBridge.getImageBaseURL(); } catch (e) {}
            }
        }
    }

    // ★ 缩略图 URL 按图片 ID 哈希在 2 个 origin 间轮询分流：
    //   浏览器为每个 origin 分配独立 6 连接池，两个 origin 共 12 连接，
    //   大幅缓解大图库批量加载时的连接排队（同一张图始终走同一 origin，缓存命中稳定）。
    function makeThumbURL(imgID, lastModified) {
        let base = cachedHttpBaseURL;
        if (cachedThumbBaseURL2 && imgID) {
            // 取 ID 首字符散列值判断奇偶，同一 ID 恒定落在同一 origin
            let h = 0;
            for (let i = 0; i < imgID.length; i++) {
                h = (h * 31 + imgID.charCodeAt(i)) | 0;
            }
            if ((h & 1) !== 0) {
                base = cachedThumbBaseURL2;
            }
        }
        return base + '/thumb/' + imgID + '?t=' + lastModified + '&g=' + cachedThumbGen;
    }

    async function refreshThumbGen() {
        if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
            cachedThumbGen = await WailsBridge.getThumbGeneration();
        }
        // 更新所有图片对象的 thumbnailUrl
        for (const img of images) {
            if (img.id && img.lastModified) {
                img.thumbnailUrl = makeThumbURL(img.id, img.lastModified);
            }
        }
        // 更新 DOM 中所有缩略图 URL 的 &g= 参数，立即触发浏览器重新请求
        const newGen = '&g=' + cachedThumbGen;
        galleryGrid.querySelectorAll('img[src*="/thumb/"], img[data-src*="/thumb/"]').forEach(img => {
            if (img.src && img.src.includes('/thumb/')) {
                img.src = img.src.replace(/&g=\d+/, newGen);
            }
            const ds = img.dataset.src;
            if (ds && ds.includes('/thumb/')) {
                img.dataset.src = ds.replace(/&g=\d+/, newGen);
            }
        });
    }

    async function loadImagesFromServer(folderPath, offset = 0, limit = 0) {
        try {
            let serverImages, total;
            const isWails = typeof WailsBridge !== 'undefined' && WailsBridge.isWails();

            if (isWails) {
                const result = await WailsBridge.getImages({ folder: folderPath || '', offset, limit, sortOrder: sortOrder || 'date-desc' });
                serverImages = result.items || result;
                total = result.total || 0;
                await ensureBaseURLs();
                if (!cachedHttpBaseURL) {
                    console.error('[Gallery] 获取 HTTP 服务器地址失败');
                    return { images: [], total: 0 };
                }
            } else {
                let url = '/api/images';
                const params = [];
                if (folderPath) {
                    params.push('folder=' + encodeURIComponent(folderPath));
                }
                if (offset) params.push('offset=' + offset);
                if (limit) params.push('limit=' + limit);
                if (sortOrder) params.push('sortOrder=' + encodeURIComponent(sortOrder));
                if (params.length > 0) {
                    url += '?' + params.join('&');
                }
                const response = await fetch(url);
                if (!response.ok) {
                    throw new Error('获取图片列表失败 (HTTP ' + response.status + ')');
                }
                const json = await response.json();
                serverImages = json.items || json;
                total = json.total || 0;
            }

            const imageList = Array.isArray(serverImages) ? serverImages : (serverImages.items || []);
            const len = imageList.length;
            const frontendImages = new Array(len);
            for (let i = 0; i < len; i++) {
                const img = imageList[i];
                const imageURL = isWails ? ((cachedImageBaseURL || cachedHttpBaseURL) + '/image/' + img.id) : '/image/' + img.id;
                const thumbURL = isWails ? (makeThumbURL(img.id, img.lastModified)) : '/thumb/' + img.id + '?t=' + (img.lastModified || 0);
                
                frontendImages[i] = {
                    id: img.id,
                    path: img.path,
                    name: img.name,
                    size: img.size,
                    lastModified: img.lastModified,
                    createdAt: img.createdAt || 0,
                    folder: img.folder,
                    rootPath: img.rootPath,
                    rootId: img.rootPath,
                    url: imageURL,
                    thumbnailUrl: thumbURL,
                    width: img.width || 0,
                    height: img.height || 0,
                    displayName: img.rootPath ? img.rootPath.split(/[\\/]/).pop() : '',
                    metadata: null,
                    file: null,
                    _loaded: true,
                    _fromServer: true,
                    isVideo: img.isVideo || false,
                    isAudio: img.isAudio || false
                };
            }

            return { images: frontendImages, total: total || frontendImages.length };
        } catch (err) {
            console.warn('[Gallery] 从后端加载图片失败:', err.message);
            return { images: [], total: 0 };
        }
    }

    /**
     * 根据路径列表精确加载图片（用于标签/收藏过滤，避免全量查询）
     * 与 loadImagesFromServer 共享 URL 构造逻辑，仅数据源不同
     */
    async function loadImagesByPaths(paths, offset = 0, limit = 0) {
        try {
            let serverImages, total;
            const isWails = typeof WailsBridge !== 'undefined' && WailsBridge.isWails();

            if (isWails) {
                const result = await WailsBridge.getImagesByPaths(paths, offset, limit, sortOrder || 'date-desc');
                serverImages = result.items || result;
                total = result.total || 0;
                await ensureBaseURLs();
            } else {
                const response = await fetch('/api/images-by-paths', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ paths, offset, limit, sortOrder: sortOrder || '' })
                });
                if (!response.ok) {
                    throw new Error('获取图片列表失败 (HTTP ' + response.status + ')');
                }
                const json = await response.json();
                serverImages = json.items || json;
                total = json.total || 0;
            }

            const imageList = Array.isArray(serverImages) ? serverImages : (serverImages.items || []);
            const len = imageList.length;
            const frontendImages = new Array(len);
            for (let i = 0; i < len; i++) {
                const img = imageList[i];
                const imageURL = isWails ? ((cachedImageBaseURL || cachedHttpBaseURL) + '/image/' + img.id) : '/image/' + img.id;
                const thumbURL = isWails ? (makeThumbURL(img.id, img.lastModified)) : '/thumb/' + img.id + '?t=' + (img.lastModified || 0);
                frontendImages[i] = {
                    id: img.id,
                    path: img.path,
                    name: img.name,
                    size: img.size,
                    lastModified: img.lastModified,
                    createdAt: img.createdAt || 0,
                    folder: img.folder,
                    rootPath: img.rootPath,
                    rootId: img.rootPath,
                    url: imageURL,
                    thumbnailUrl: thumbURL,
                    width: img.width || 0,
                    height: img.height || 0,
                    displayName: img.rootPath ? img.rootPath.split(/[\\/]/).pop() : '',
                    metadata: null,
                    file: null,
                    _loaded: true,
                    _fromServer: true,
                    isVideo: img.isVideo || false,
                    isAudio: img.isAudio || false
                };
            }

            return { images: frontendImages, total: total || frontendImages.length };
        } catch (err) {
            console.warn('[Gallery] 按路径加载图片失败:', err.message);
            return { images: [], total: 0 };
        }
    }

    /**
     * 将后端加载的图片合并到全局 images 数组中
     * ★ 优化：使用 Map 索引代替 Set + 线性扫描
     * @param {Array} serverImages - 从后端加载的图片列表
     */
    function mergeServerImages(serverImages) {
        if (!serverImages || serverImages.length === 0) return;

        // ★ 使用 Map 建立路径索引，O(1) 查找
        if (!images._pathIndex) {
            images._pathIndex = new Map();
            for (let i = 0; i < images.length; i++) {
                images._pathIndex.set(images[i].path, i);
            }
        }
        
        let addedCount = 0;
        let updatedCount = 0;
        for (const img of serverImages) {
            const existingIdx = images._pathIndex.get(img.path);
            if (existingIdx !== undefined) {
                // 路径相同时，同步最新的 id 和 url（使用稳定ID后理论上不变，但双保险）
                images[existingIdx].id  = img.id;
                images[existingIdx].url = img.url;
                images[existingIdx].thumbnailUrl = img.thumbnailUrl;
                updatedCount++;
            } else {
                const idx = images.length;
                images.push(img);
                images._pathIndex.set(img.path, idx);
                addedCount++;
            }
        }
        
        if (addedCount > 0 || updatedCount > 0) {
            console.log(`[Gallery] 合并了 ${addedCount} 张后端图片到全局列表，更新了 ${updatedCount} 张已有图片`);
            applyCurrentFilter();
            sortImages();
            updateImageCount();
        }
    }

    /**
     * ★ 使路径索引失效（当 images 数组被重新排序或大量修改后调用）
     */
    function invalidatePathIndex() {
        delete images._pathIndex;
    }

    /**
     * ★ 以"重新导入"方式刷新指定根目录：清除该根的旧图片，从后端全量加载并合并
     *    等效于移除文件夹后重新添加，但保留 importedRoots 记录和 displayName
     */
    async function refreshRootFromServer(rootPath) {
        const normalizedRoot = (rootPath || '').replace(/\\/g, '/');
        if (!normalizedRoot) return { count: 0, rootPath };

        // 1. 移除该 rootPath 所有来自后端的旧图片
        images = images.filter(img => {
            if (!img._fromServer) return true;
            const imgRoot = (img.rootPath || '').replace(/\\/g, '/');
            return imgRoot !== normalizedRoot && !imgRoot.startsWith(normalizedRoot + '/');
        });
        invalidatePathIndex();

        // 清除该根目录下所有子文件夹的缓存元数据
        for (const key of Object.keys(folderCacheMeta)) {
            if (key === normalizedRoot || key.startsWith(normalizedRoot + '/')) {
                delete folderCacheMeta[key];
            }
        }

        // 2. 从后端按文件夹过滤加载（避免拉取全部 44 万张图片）
        const { images: allServerImages } = await loadImagesFromServer(rootPath, 0, FOLDER_LOOKAHEAD);

        // 3. 筛选出该根目录下的图片（服务器已按 folder 过滤，此处二次确认）
        const rootImages = allServerImages.filter(img => {
            const imgRoot = (img.rootPath || '').replace(/\\/g, '/');
            return imgRoot === normalizedRoot || imgRoot.startsWith(normalizedRoot + '/');
        });

        // 4. 合并到全局 images 数组
        if (rootImages.length > 0) {
            images.push(...rootImages);
        }

        // 5. 重新应用当前过滤并渲染
        applyCurrentFilter();
        sortImages();
        updateImageCount();

        if (isFilteringActive && filteredImages.length > 100) {
            if (currentLayout === 'masonry') {
                renderMasonry(filteredImages);
            } else if (currentLayout === 'pinterest') {
                renderPinterest(filteredImages);
            } else if (currentLayout === 'list') {
                renderList(filteredImages);
            } else {
                progressiveRender(filteredImages);
            }
        } else if (isFilteringActive) {
            render();
        } else if (images.length > 100) {
            if (currentLayout === 'masonry') {
                renderMasonry(images);
            } else if (currentLayout === 'pinterest') {
                renderPinterest(images);
            } else if (currentLayout === 'list') {
                renderList(images);
            } else {
                progressiveRender(images);
            }
        } else {
            render();
        }

        console.log(`[Gallery] 已从后端重新加载根目录: ${normalizedRoot}，共 ${rootImages.length} 张图片`);
        return { count: rootImages.length, rootPath };
    }

    // ==================== 浏览器回退导入（仅非 Wails 环境） ====================

    /**
     * 浏览器回退：showDirectoryPicker() 导入。
     * ★ 桌面版(Wails)不使用此函数——添加文件夹走 openSystemFolderPicker 的
     *   Go 原生对话框（SelectFolder），直接拿到真实路径并注册到后端扫描。
     *   此分支仅当程序运行在纯浏览器环境时才会触发。
     */
    async function importFromDirectoryPicker() {
        try {
            if (!window.showDirectoryPicker) {
                showToast(t('toast.fsa_not_supported'), 'error');
                return null;
            }

            const handle = await window.showDirectoryPicker({ mode: 'read' });
            const rootName = handle.name;

            showLoading(true);

            // 优先尝试借助 Electron/Chromium 暴露的绝对路径
            let possiblePath = handle.path || handle.fullPath || null;

            if (!possiblePath) {
                // ★ 桌面版(Wails)不进入此分支：添加文件夹走 openSystemFolderPicker 的
                //   Go 原生对话框（SelectFolder），直接拿到真实路径。
                //   浏览器拿不到真实路径是 Web 安全限制，不再要求用户手动输入路径。
                showLoading(false);
                App.showToast('浏览器无法获取文件夹真实路径。桌面版请通过 Wails 原生对话框添加文件夹。', 'error');
                return null;
            }

            // ★ 有路径（自动获取或用户输入）：由 Go 后端扫描文件系统
            App.showToast(t('toast.scanning_folder').replace('{name}', rootName), 'info');

            let result;
            // ★ Wails 环境：直接调用 Go 函数
            if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
                result = await WailsBridge.scanFolder(possiblePath);
                if (!result || !result.success) {
                    throw new Error((result && result.message) || '注册扫描目录失败');
                }
            } else {
                const response = await fetch('/api/scan-folder', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: possiblePath })
                });
                result = await response.json().catch(() => ({}));
                if (!response.ok) {
                    throw new Error(result.error || '注册扫描目录失败');
                }
            }
            const savedRootPath = result.folderPath || possiblePath;
            console.log(`[Gallery] 后端已注册扫描目录: ${savedRootPath}`);

            // ★ 从后端按文件夹过滤加载已扫描的图片列表
            const serverImages = (await loadImagesFromServer(savedRootPath, 0, FOLDER_LOOKAHEAD)).images;
            const rootImages = serverImages.filter(img => img.rootPath === savedRootPath);
            if (rootImages.length > 0) {
                // 移除旧的同路径图片，防止重复
                images = images.filter(img => img.rootPath !== savedRootPath || !img._fromServer);
                images.push(...rootImages);
                console.log(`[Gallery] 从后端加载了 ${rootImages.length} 张图片`);
            }

            // ★ 将文件夹信息添加到 importedRoots
            if (!importedRoots.some(r => r.rootId === savedRootPath)) {
                importedRoots.push({
                    rootId: savedRootPath,
                    path: savedRootPath,
                    name: rootName,
                    handleName: rootName,
                    displayName: rootName
                });
                saveImportedRootsToServer().catch(err => {
                    console.warn('[Gallery] 保存导入文件夹信息到后端失败:', err.message);
                });
            }

            applyCurrentFilter();
            sortImages();
            updateImageCount();
            showLoading(false);

            return {
                importedCount: rootImages.length,
                displayName: rootName,
                savedRootPath
            };
        } catch (err) {
            showLoading(false);
            if (err.name === 'AbortError' || err.message?.includes('abort')) {
                console.log('[Gallery] 用户取消了文件夹选择');
                return null;
            }
            console.error('[Gallery] 导入文件夹失败:', err);
            showToast(t('toast.import_failed') + ': ' + err.message, 'error');
            return null;
        }
    }

    /**
     * 已删除：restoreFromDirectoryHandles（File System Access API 目录句柄恢复）。
     * 目录句柄是浏览器私有的"授权凭证"，不是真实路径，且该函数从未被调用。
     * 路径唯一来源 = 后端真实路径（GetFolders / importedRoots），句柄机制整体废弃。
     */

    // ==================== 本地文件夹导入（兼容旧版 webkitdirectory） ====================

    async function importFromFileList(fileList) {
        showLoading(true);

        try {
            const files = Array.from(fileList || []);
            const imageFiles = files.filter(isImageFileObject);

            if (imageFiles.length === 0) {
                return { importedCount: 0, skippedCount: files.length, rootPath: null };
            }

            const rootName = getRootNameFromFiles(imageFiles);
            // ★ 生成唯一 rootId，使同名文件夹可以共存
            const rootId = 'root_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
            const rootPath = rootId; // 内部使用 rootId 作为标识

            // 不再检查重复，同名文件夹可以共存（不同路径的同名文件夹是不同内容）

            const hasStructuredRelativePaths = imageFiles.some(file => {
                const relativePath = normalizeRelativePath(file.webkitRelativePath || '');
                return relativePath.includes('/');
            });

            const existingPaths = new Set(images.map(img => img.path));
            const importedImages = [];
            for (const file of imageFiles) {
                const rawRelativePath = hasStructuredRelativePaths
                    ? normalizeRelativePath(file.webkitRelativePath || file.name)
                    : file.name;
                const parsed = parseRelativePath(rawRelativePath, rootName, hasStructuredRelativePaths);
                const imagePath = parsed.fullPath;

                if (existingPaths.has(imagePath)) {
                    continue;
                }

                // ★ 按需加载：导入时只记录文件信息，不创建 ObjectURL
                // URL.createObjectURL 会在点击文件夹时才执行
                const imgEntry = {
                    id: createLocalImageId(rawRelativePath, file),
                    path: imagePath,
                    relativePath: parsed.relativePath,
                    name: file.name,
                    size: file.size || 0,
                    lastModified: file.lastModified || Date.now(),
                    folder: parsed.folder,
                    rootPath,       // 内部使用 rootId
                    rootId,         // 唯一根目录 ID
                    displayName: rootName, // 显示名称，默认为文件夹名，可自定义
                    url: null,           // 延迟加载
                    thumbnailUrl: null,   // 延迟加载
                    metadata: null,
                    file,
                    _loaded: false        // 标记是否已加载
                };

                importedImages.push(imgEntry);
            }

            images.push(...importedImages);

            const rootInfo = {
                rootId: rootId,
                path: rootId,         // 树节点统一使用 rootId 作为路径标识
                name: rootName,       // 原始文件夹名
                handleName: rootName,
                displayName: rootName // 显示名称，可自定义
            };
            importedRoots.push(rootInfo);

            // ★ 保存导入的文件夹信息到后端 settings.json（跨浏览器持久化）
            saveImportedRootsToServer().catch(err => {
                console.warn('[Gallery] 保存导入文件夹信息到后端失败:', err.message);
            });

            applyCurrentFilter();
            sortImages();
            updateImageCount();

            // ★ 导入后不渲染图片，只更新文件夹树（由 Sidebar 调用 refreshFolderTree）
            // 清空画廊显示，避免空白
            _clearGrid();
            galleryGrid.className = 'gallery-grid';
            showGalleryPlaceholder('请点击左侧文件夹来浏览图片');

            return {
                importedCount: importedImages.length,
                skippedCount: files.length - imageFiles.length,
                rootPath,
                rootId,
                displayName: rootName
            };
        } finally {
            showLoading(false);
        }
    }

    async function reloadImportedRoot(rootPath) {
        // rootPath 可能是 rootId 或原始路径，兼容处理
        const rootImages = images.filter(img => img.rootPath === rootPath || img.rootId === rootPath);
        if (rootImages.length === 0) {
            throw new Error('未找到对应的已导入文件夹');
        }

        const files = rootImages.map(img => img.file).filter(Boolean);
        if (files.length === 0) {
            throw new Error('该文件夹的原始文件对象已不可用，请重新选择文件夹');
        }

        // 释放已加载的 ObjectURL
        for (const img of rootImages) {
            if (img._loaded && img.thumbnailUrl && img.thumbnailUrl.startsWith('blob:')) {
                URL.revokeObjectURL(img.thumbnailUrl);
            }
        }
        images = images.filter(img => img.rootPath !== rootPath && img.rootId !== rootPath);
        if (currentFolderFilter && (currentFolderFilter === rootPath || currentFolderFilter.startsWith(rootPath + '/'))) {
            currentFolderFilter = null;
        }

        return importFromFileList(files);
    }

    async function removeImportedRoot(rootPath) {
        if (!rootPath) return false;

        // ★ 修复 Bug 1：规范化路径比较，解决斜杠风格不一致的问题
        const normalized = (rootPath || '').replace(/\\/g, '/').toLowerCase();
        console.log('[删除诊断] removeImportedRoot 进入: rootPath=', rootPath, ' normalized=', normalized, ' importedRoots 当前=', importedRoots.map(r => r.rootId || r.path));

        // rootPath 可能是 rootId 或原始路径，优先规范化匹配
        let toRemove = images.filter(img => {
            const imgRoot = (img.rootPath || '').replace(/\\/g, '/').toLowerCase();
            const imgRootId = (img.rootId || '').replace(/\\/g, '/').toLowerCase();
            return imgRoot === normalized || imgRootId === normalized;
        });

        // ★ 修复 Bug 1：即使 images 中没有图片（后端已删除），也要清理 importedRoots
        //    并且要移除对应的 images（如果存在）
        if (toRemove.length > 0) {
            releaseImagesByRoot(rootPath);
            const removePaths = new Set(toRemove.map(img => img.path));
            images = images.filter(img => !removePaths.has(img.path));
            invalidatePathIndex();

            // 清除该根目录下所有缓存元数据
            for (const key of Object.keys(folderCacheMeta)) {
                if (key === normalized || key.startsWith(normalized + '/')) {
                    delete folderCacheMeta[key];
                }
            }
        }

        // ★ 修复 Bug 1：规范化比较 importedRoots，确保能匹配到后端注册的真实路径
        importedRoots = importedRoots.filter(root => {
            const rId = (root.rootId || '').replace(/\\/g, '/').toLowerCase();
            const rPath = (root.path || '').replace(/\\/g, '/').toLowerCase();
            const rName = (root.name || '').replace(/\\/g, '/').toLowerCase();
            return rId !== normalized && rPath !== normalized && rName !== normalized;
        });
        console.log('[删除诊断] removeImportedRoot 过滤后 importedRoots 剩余=', importedRoots.map(r => r.rootId || r.path), ' 长度=', importedRoots.length, ' loadFlag=', importedRootsLoaded);

        if (currentFolderFilter) {
            const currentNorm = currentFolderFilter.replace(/\\/g, '/').toLowerCase();
            if (currentNorm === normalized || currentNorm.startsWith(normalized + '/')) {
                currentFolderFilter = null;
            }
        }

        applyCurrentFilter();
        sortImages();
        updateImageCount();
        render();

        // 持久化清理后的 importedRoots
        await saveImportedRootsToServer();

        return true;
    }

    async function loadAll() {
        applyCurrentFilter();
        sortImages();
        
        // 刷新时如果图片未加载，按需加载当前过滤的图片
        const displayImages = isFilteringActive ? filteredImages : images;
        const hasAnyLoaded = displayImages.some(img => img._loaded);
        if (!hasAnyLoaded && displayImages.length > 0) {
            // 不自动加载全部，只更新计数
            updateImageCount();
            return;
        }
        
        render();
    }

    async function loadFromServer(folderPath) {
        // 已废弃，保留兼容
    }

    function hasImages() {
        return images.length > 0;
    }

    function getFolderTree() {
        const roots = [];
        
        // ★ 预构建 rootId -> images 的索引，避免多次 filter
        const rootImageMap = new Map();
        for (const img of images) {
            const rid = img.rootId || img.rootPath;
            if (!rootImageMap.has(rid)) {
                rootImageMap.set(rid, []);
            }
            rootImageMap.get(rid).push(img);
        }
        
        for (const root of importedRoots) {
            const rootImages = rootImageMap.get(root.rootId) || [];
            const rootNode = {
                name: root.name,
                path: root.rootId,
                rootId: root.rootId,
                displayPath: root.displayName || root.name,
                displayName: root.displayName || root.name,
                expanded: false,
                imageCount: rootImages.length,
                isRoot: true,
                children: []
            };

            const nodeMap = new Map();
            nodeMap.set(root.rootId, rootNode);

            // ★ 第一遍：构建树结构 + 直接计数
            // folderPath -> directCount (该文件夹直属的图片数)
            const directCounts = new Map();
            directCounts.set(root.rootId, 0);

            for (const img of rootImages) {
                const folder = img.folder || '';
                
                // 统计直属图片计数
                const imgFolderPath = folder ? `${root.rootId}/${folder}` : root.rootId;
                directCounts.set(imgFolderPath, (directCounts.get(imgFolderPath) || 0) + 1);
                
                if (!folder) continue;

                const parts = folder.split('/').filter(Boolean);
                let parentPath = root.rootId;
                let currentRelative = '';

                for (const part of parts) {
                    currentRelative = currentRelative ? `${currentRelative}/${part}` : part;
                    const currentPath = `${root.rootId}/${currentRelative}`;

                    if (!nodeMap.has(currentPath)) {
                        const node = {
                            name: part,
                            path: currentPath,
                            displayPath: currentPath,
                            expanded: false,
                            imageCount: 0,
                            isRoot: false,
                            children: []
                        };
                        nodeMap.set(currentPath, node);
                        const parentNode = nodeMap.get(parentPath);
                        if (parentNode) {
                            parentNode.children.push(node);
                        }
                    }

                    parentPath = currentPath;
                }
            }

            // ★ 第二遍：自底向上计算 imageCount（包含子文件夹）
            // 使用 BFS 反向：先收集所有节点按深度排序
            const allNodes = Array.from(nodeMap.values());
            // 按路径深度降序排列（最深的先处理）
            allNodes.sort((a, b) => {
                const depthA = (a.path.match(/\//g) || []).length;
                const depthB = (b.path.match(/\//g) || []).length;
                return depthB - depthA;
            });
            
            // 先赋值直接计数
            for (const node of allNodes) {
                node.imageCount = directCounts.get(node.path) || 0;
            }
            
            // 再自底向上累加子节点的计数到父节点
            for (const node of allNodes) {
                if (node.children && node.children.length > 0) {
                    for (const child of node.children) {
                        node.imageCount += child.imageCount;
                    }
                }
            }

            sortFolderNodes(rootNode.children);
            roots.push(rootNode);
        }

        return roots;
    }

    // ==================== 渐进式渲染 ====================

    /**
     * 渐进式渲染：将大量图片分批次渲染，避免卡顿
     * 每帧渲染一批，通过 requestAnimationFrame 调度
     * @param {Array} displayImages - 要渲染的图片数组
     * @param {Object} options - 配置项
     * @param {number} options.batchSize - 每批渲染数量（默认 50）
     */
    function progressiveRender(displayImages, options = {}) {
        // 取消之前的渐进渲染
        cancelProgressiveRender();

        hideGalleryPlaceholder();

        // ★ DOM/GC 优化：列表超大时一次性创建全部卡片会让 DOM 膨胀、滚动/GC 变卡。
        //   直接委托虚拟化 renderGrid(只渲染视口+缓冲行)。progressiveRender 保留给
        //   中小列表(逐批淡入更好看),超大数据走虚拟化更划算。
        if (displayImages.length > 300) {
            renderGrid(displayImages);
            updateImageCount();
            return;
        }

        const batchSize = options.batchSize || getOptimalBatchSize() * 5;  // 默认 50-100 张/帧

        isProgressiveRendering = true;
        progressiveRenderCancel = false;

        // 清空画廊
        _clearGrid();
        galleryGrid.className = 'gallery-grid';
        updateGridColumns();

        // 如果图片数量少，直接一次性渲染
        if (displayImages.length <= batchSize * 2) {
            for (const img of displayImages) {
                galleryGrid.appendChild(createImageCard(img));
            }
            isProgressiveRendering = false;
            updateImageCount();
            return;
        }

        let currentIndex = 0;

        function renderBatch() {
            if (progressiveRenderCancel) {
                isProgressiveRendering = false;
                return;
            }

            const end = Math.min(currentIndex + batchSize, displayImages.length);
            const fragment = document.createDocumentFragment();
            for (let i = currentIndex; i < end; i++) {
                fragment.appendChild(createImageCard(displayImages[i]));
            }
            galleryGrid.appendChild(fragment);

            currentIndex = end;

            if (currentIndex < displayImages.length) {
                progressiveRenderTimer = requestAnimationFrame(renderBatch);
            } else {
                isProgressiveRendering = false;
                updateImageCount();
            }
        }

        progressiveRenderTimer = requestAnimationFrame(renderBatch);
    }

    function cancelProgressiveRender() {
        if (progressiveRenderTimer) {
            cancelAnimationFrame(progressiveRenderTimer);
            progressiveRenderTimer = null;
        }
        progressiveRenderCancel = true;
        isProgressiveRendering = false;
    }

    function isProgressivelyRendering() {
        return isProgressiveRendering;
    }

    // ==================== 过滤 ====================

    // imageFolderKey 计算并缓存图片的"所属文件夹路径"(rootId|rootPath + "/" + folder)。
    // ★ DOM/GC 优化：applyCurrentFilter / 缓存命中筛选 / pruneImagesCache 原本每轮对
    //   每张图重复 `replace(/\\/g,'/')` + 字符串拼接来算 folderKey —— 大规模下是频繁的
    //   字符串分配(GC 垃圾)。图片的 rootId/rootPath/folder 在加载后固定不变,故缓存一次、
    //   之后 O(1) 取用。0 分配。
    function imageFolderKey(img) {
        if (img._folderKey !== undefined) return img._folderKey;
        const r = (img.rootId || img.rootPath || '').replace(/\\/g, '/');
        const f = (img.folder || '').replace(/\\/g, '/');
        img._folderKey = f ? `${r}/${f}` : r;
        return img._folderKey;
    }

    function applyCurrentFilter(options = {}) {
        const includeDescendants = options.includeDescendants !== false;
        // ★ auto dedup: remove duplicate entries before filtering
        images = _dedupImages(images);

        if (!currentFolderFilter) {
            // ★ 收藏/标签维度过滤：原实现直接 filteredImages = images（全库），
            //   收藏视图里任何路径调到这里都会放出未收藏的图片
            if (currentFavoriteFilter) {
                const pathSet = new Set(favPaths);
                filteredImages = images.filter(img => pathSet.has(img.path));
                return;
            }
            if (currentTagFilter && tagPaths.length > 0) {
                const pathSet = new Set(tagPaths);
                // ★ 标签视图内勾选"仅显示收藏":与收藏集合取交集
                if (tagViewFavOnly) {
                    filteredImages = images.filter(img => pathSet.has(img.path) && favoriteCache.has(img.path));
                } else {
                    filteredImages = images.filter(img => pathSet.has(img.path));
                }
                return;
            }
            // 真正的全量视图：直接引用原数组（避免复制）
            filteredImages = images;
            return;
        }

        // ★ 规范化过滤路径（只计算一次）
        const normalizedFilter = currentFolderFilter.replace(/\\/g, '/');
        const filterPrefix = normalizedFilter + '/';
        
        // ★ 直接过滤，不先复制整个数组
        const len = images.length;
        const result = [];
        // ★ 文件夹标签：手动标记的图片也纳入视图（即使不在该文件夹路径下）
        const extraSet = folderTagExtraPaths;

        for (let i = 0; i < len; i++) {
            const img = images[i];
            const imageFolderPath = imageFolderKey(img);

            const inExtra = !!extraSet && extraSet.has(img.path);
            if (includeDescendants) {
                if (imageFolderPath === normalizedFilter ||
                    imageFolderPath.startsWith(filterPrefix) ||
                    inExtra) {
                    result.push(img);
                }
            } else {
                if (imageFolderPath === normalizedFilter || inExtra) {
                    result.push(img);
                }
            }
        }

        filteredImages = result;
    }

    /**
     * ★ 在标签/收藏视图中执行批量操作后，重新过滤视图以实时反映变化
     */
    async function refreshCurrentFilteredView() {
        if (currentTagFilter) {
            const taggedPaths = await Storage.getImagesForTag(currentTagFilter);
            if (taggedPaths && taggedPaths.linkedFolder) {
                // ★ 文件夹标签：重新计算"手动标记但不在文件夹内"的附加图片集合，
                //   再按文件夹过滤重建视图（含附加图片）。
                const manualPaths = taggedPaths.manualPaths || [];
                const normFolder = String(taggedPaths.linkedFolder).replace(/\\/g, '/');
                folderTagExtraPaths = new Set(manualPaths.filter(p => {
                    const n = String(p).replace(/\\/g, '/');
                    return !(n === normFolder || n.startsWith(normFolder + '/'));
                }));
                applyCurrentFilter();
                sortImages();
                if (filteredImages.length > 100) {
                    if (currentLayout === 'masonry') {
                        renderMasonry(filteredImages);
                    } else if (currentLayout === 'pinterest') {
                        renderPinterest(filteredImages);
                    } else if (currentLayout === 'list') {
                        renderList(filteredImages);
                    } else {
                        progressiveRender(filteredImages);
                    }
                } else {
                    render();
                }
                return;
            }
            const pathSet = new Set(taggedPaths);
            filteredImages = tagViewFavOnly
                ? images.filter(img => pathSet.has(img.path) && favoriteCache.has(img.path))
                : images.filter(img => pathSet.has(img.path));
            sortImages();
            if (filteredImages.length > 100) {
                if (currentLayout === 'masonry') {
                    renderMasonry(filteredImages);
                } else if (currentLayout === 'pinterest') {
                    renderPinterest(filteredImages);
                } else if (currentLayout === 'list') {
                    renderList(filteredImages);
                } else {
                    progressiveRender(filteredImages);
                }
            } else {
                render();
            }
        } else if (currentFavoriteFilter) {
            const favPathList = await Storage.getAllFavorites();
            // ★ 同步模块级收藏分页状态:原实现用局部变量遮蔽了 favPaths,
            //   分页变量停留旧快照,滚动增量加载会把已取消的收藏再次拉进视图
            favPaths = favPathList;
            favLoadTotal = favPaths.length;
            if (favLoadOffset > favLoadTotal) favLoadOffset = favLoadTotal;
            // 过滤统一走 applyCurrentFilter(内含收藏维度处理)
            applyCurrentFilter();
            sortImages();
            if (filteredImages.length > 100) {
                if (currentLayout === 'masonry') {
                    renderMasonry(filteredImages);
                } else if (currentLayout === 'pinterest') {
                    renderPinterest(filteredImages);
                } else if (currentLayout === 'list') {
                    renderList(filteredImages);
                } else {
                    progressiveRender(filteredImages);
                }
            } else {
                render();
            }
        }
    }

    /**
     * 判断 folderPath 是否为后端注册的真实路径
     * 通过 importedRoots 中的 rootId 匹配，而非路径格式判断
     */
    async function isServerRegisteredPath(folderPath) {
        if (!folderPath) return false;
        // ★ Wails 模式下，侧栏可点的任何文件夹都来自后端已注册根，直接返回 true。
        //   否则启动初期 importedRoots / Storage 尚未加载完成时会被误判为 false，
        //   而 filterByFolder 的"从后端加载"整段逻辑都在这条判断之内 → 直接什么都不加载，
        //   表现为"点击文件夹不读盘、不出图"。
        if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
            return true;
        }
        const normalized = folderPath.replace(/\\/g, '/').toLowerCase();
        // ★ 先用内存中的 importedRoots 快速判断，避免每次异步查 Storage
        for (const root of importedRoots) {
            const rootId = (root.rootId || '').replace(/\\/g, '/').toLowerCase();
            if (rootId === normalized || normalized.startsWith(rootId + '/')) {
                return true;
            }
        }
        // 内存未命中，回退到 Storage 查询（首次或 importedRoots 未加载时）
        try {
            const roots = await Storage.getRegisteredRoots();
            return (roots || []).some(r => {
                const rootId = r.replace(/\\/g, '/').toLowerCase();
                return rootId === normalized || normalized.startsWith(rootId + '/');
            });
        } catch (err) {
            console.warn('[isServerRegisteredPath] 查询失败:', err.message);
            return false;
        }
    }

    /**
     * ★ 问题一修复：中断前一个文件夹切换请求
     */
    // ==================== 文件夹分页增量加载 ====================

    // ★ 节流时间戳，防止 scroll 事件连续触发多次加载
    let _lastScrollCheckTime = 0;
    let _lastPageDiagAt = 0; // 分页诊断节流

    function getViewportLastImageIndex() {
        if (!galleryScroll || filteredImages.length === 0) return 0;

        const viewBottom = galleryScroll.scrollTop + galleryScroll.clientHeight;

        if (currentLayout === 'masonry') {
            const rowH = getThumbSize() + 8;
            const lastVisibleRow = Math.floor(viewBottom / rowH);
            // ★ 二分（masonryLayout 按 row 单调递增；原实现 findLast/reverse 是 O(N)）
            let lo = 0, hi = masonryLayout.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (masonryLayout[mid].row <= lastVisibleRow) lo = mid + 1; else hi = mid; }
            return lo > 0 ? masonryLayout[lo - 1].imgIndex : 0;
        }

        if (currentLayout === 'pinterest') {
            // ★ 二分 y 排序索引 + 前缀最大 imgIndex（原实现 O(N) reduce）
            if (pinterestByY.length === 0) return 0;
            let lo = 0, hi = pinterestByY.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (pinterestByY[mid].y <= viewBottom) lo = mid + 1; else hi = mid; }
            return lo > 0 ? pinterestPrefixMaxIdx[lo - 1] : 0;
        }

        if (currentLayout === 'list') {
            const rowStep = getThumbSize() + 8;
            const lastVisibleRow = Math.floor(viewBottom / rowStep);
            return Math.min(
                Math.max(0, (lastVisibleRow + 1) * 2 - 1),
                Math.max(0, filteredImages.length - 1)
            );
        }

        const columns = getColumnCount();
        const rowHeight = getThumbSize() + 36 + 8;
        const lastVisibleRow = Math.floor(viewBottom / rowHeight);
        return Math.min((lastVisibleRow + 1) * columns - 1, filteredImages.length - 1);
    }

    function getLoadedBottomDistance() {
        if (!galleryScroll) return Infinity;
        return Math.max(0, galleryScroll.scrollHeight - (galleryScroll.scrollTop + galleryScroll.clientHeight));
    }

    function shouldLoadMoreFolderImages(imagesAheadOfViewport) {
        if (!galleryScroll) return imagesAheadOfViewport <= FOLDER_LOOKAHEAD;
        // ★ 修复：底部预加载余量设为约 3 个视口高度。
        //   loadMoreFolderImages 是异步的（RPC + 渲染），若余量太小用户滚到底
        //   时才触发，加载期间底部是空白 → 不够丝滑。
        //   提前到 3 屏发起，滚到底时数据通常已就绪；配合 scheduleLoadMoreFollowup
        //   只在停止滚动后继续加载，不会一次连锁拉满整个文件夹造成上拉跳动。
        const bottomBuffer = Math.max(Math.round(galleryScroll.clientHeight * 3), getThumbSize() * 6);
        return imagesAheadOfViewport <= FOLDER_LOOKAHEAD || getLoadedBottomDistance() <= bottomBuffer;
    }

    function checkLoadMoreOnScroll(allowDuringScroll = false) {
        if (!isFilteringActive || (!currentFolderFilter && !currentTagFilter && !currentFavoriteFilter)) return;
        if (!allowDuringScroll && _isScrolling) return;
        if (isLoadingMoreFolder) {
            // ★ exe 实测：增量加载的 RPC 在后端忙于扫描时可能长时间不返回，
            //   isLoadingMoreFolder 被永久锁住 → 拖到底部再也不触发"加载更多"。
            //   超过 30s 强制解锁，允许下一次滚动重新发起。
            if (_loadMoreStartedAt && Date.now() - _loadMoreStartedAt > 30000) {
                trace('[Gallery] 增量加载超过 30s 未返回，强制解锁重试');
                isLoadingMoreFolder = false;
                _showLoadMoreIndicator(false);
            } else {
                return;
            }
        }

        // ★ 标签视图：按标签路径分批加载（与文件夹分页一致）。
        //   仅当没有文件夹过滤时（纯标签视图）走标签分支；
        //   文件夹关联标签（linkedFolder）同时有 currentFolderFilter，走文件夹分支。
        if (currentTagFilter && !currentFolderFilter) {
            if (tagLoadTotal === 0 || tagLoadOffset >= tagLoadTotal) return;
            const nowT = Date.now();
            const throttleT = allowDuringScroll ? 80 : 200;
            if (nowT - _lastScrollCheckTime < throttleT) return;
            _lastScrollCheckTime = nowT;
            const vpLastT = getViewportLastImageIndex();
            const aheadT = filteredImages.length - vpLastT - 1;
            if (shouldLoadMoreFolderImages(aheadT)) {
                _abortOutOfViewportLoads();
                loadMoreTagImages();
            }
            return;
        }

        // ★ 收藏视图：按收藏路径分批加载（同标签视图）
        if (currentFavoriteFilter && !currentFolderFilter) {
            if (favLoadTotal === 0 || favLoadOffset >= favLoadTotal) return;
            const nowF = Date.now();
            const throttleF = allowDuringScroll ? 80 : 200;
            if (nowF - _lastScrollCheckTime < throttleF) return;
            _lastScrollCheckTime = nowF;
            const vpLastF = getViewportLastImageIndex();
            const aheadF = filteredImages.length - vpLastF - 1;
            if (shouldLoadMoreFolderImages(aheadF)) {
                _abortOutOfViewportLoads();
                loadMoreFavoritesImages();
            }
            return;
        }

        // ★ 首次批次加载未完成时（folderLoadTotal===0）跳过增量加载，避免
        //    scroll 事件在 filterByFolder 等待 RPC 期间触发重复的 loadImagesFromServer。
        //    offset>=total 正常视为"已加载完"，但当前文件夹所属的扫描根还在导入时例外：
        //    后端 total 在涨，前端门槛若不同步会永久挡住分页（导入初期偶发卡死）。
        //    扫描期越过门槛多拉一次是安全的：空批次只会原样返回，不会冻结状态。
        if (folderLoadTotal === 0) return;
        if (folderLoadOffset >= folderLoadTotal && !_scanActiveFor(currentFolderFilter)) return;

        const now = Date.now();
        const throttleMs = allowDuringScroll ? 80 : 200;
        if (now - _lastScrollCheckTime < throttleMs) return;
        _lastScrollCheckTime = now;

        const viewportLastIndex = getViewportLastImageIndex();
        const imagesAheadOfViewport = filteredImages.length - viewportLastIndex - 1;

        if (shouldLoadMoreFolderImages(imagesAheadOfViewport)) {
            _abortOutOfViewportLoads();
            trace('[分页] 触发增量加载: ahead=' + imagesAheadOfViewport +
                ' total=' + folderLoadTotal + ' offset=' + folderLoadOffset);
            loadMoreFolderImages();
        } else {
            // 接近底部却不触发时打出判定状态（1 秒一次），定位"拖到底不加载更多"
            const bottomDist = getLoadedBottomDistance();
            if (bottomDist < Math.max(galleryScroll.clientHeight * 1.5, getThumbSize() * 3) &&
                Date.now() - _lastPageDiagAt > 1000) {
                _lastPageDiagAt = Date.now();
                trace('[分页] 底部未触发: ahead=' + imagesAheadOfViewport +
                    ' bottomDist=' + bottomDist.toFixed(0) +
                    ' total=' + folderLoadTotal + ' offset=' + folderLoadOffset +
                    ' busy=' + isLoadingMoreFolder);
            }
        }
    }

    function scheduleLoadMoreFollowup() {
        // ★ 修复：加载更多完成后不再 80ms 自动紧跟下一次加载。
        //   旧逻辑在 folderLoadOffset < folderLoadTotal 时反复自动加载，
        //   用户拉到底部会一次性连锁拉满整个文件夹，期间 scrollHeight 持续
        //   变化，往上拉时滚动位置不断被扰动 → "跳来跳去"。
        //   现在只等用户滚动到底部附近再加载，逐步增量，滚动稳定。
        if (_loadMoreFollowupTimer) return;
        _loadMoreFollowupTimer = setTimeout(() => {
            _loadMoreFollowupTimer = null;
            if (!_isScrolling) {
                checkLoadMoreOnScroll();
            } else {
                // ★ 滚动尚未停止时不能把这次检查丢掉，否则底部提示一直挂着、
                //   也不再自动补载（表现为"显示正在加载更多图片"却永远不动）。
                scheduleLoadMoreFollowup();
            }
        }, 120);
    }

    async function loadMoreFolderImages() {
        if (!currentFolderFilter || isLoadingMoreFolder) return;
        isLoadingMoreFolder = true;
        _loadMoreStartedAt = Date.now();
        _showLoadMoreIndicator(true, _loadMoreProgressText());
        trace('[分页] loadMoreFolderImages 开始: offset=' + folderLoadOffset + '/' + folderLoadTotal);

        // ★ 修复：把 folderPath 提到 try 外声明，finally 中需要用它判断文件夹是否已切换
        const folderPath = currentFolderFilter;

        try {
            const viewportLastIndex = getViewportLastImageIndex();
            const imagesAheadOfViewport = Math.max(0, filteredImages.length - viewportLastIndex - 1);
            const fetchCount = Math.max(FOLDER_FETCH_BATCH, FOLDER_LOOKAHEAD - imagesAheadOfViewport);

            const result = await loadImagesFromServer(folderPath, folderLoadOffset, fetchCount);

            // ★ 修复：等待返回时用户可能已切换到其他文件夹，
            //   此时不能把旧文件夹的图片 push 进 images，也不能覆盖 folderLoadTotal/Offset，
            //   否则会把上一个文件夹的内容渲染进当前文件夹（A 是 B 的子文件夹时尤其明显，
            //   因为 B 带 descendants 会匹配 A 的图片，appendImageCards 会重建 DOM 显示 A 的图片）。
            if (folderPath !== currentFolderFilter) {
                console.log('[Gallery] 增量加载返回时文件夹已切换，丢弃结果:', folderPath, '->', currentFolderFilter);
                return;
            }

            if (result.images.length === 0) {
                // ★ 空批次≠没有更多：导入期间后端可能暂时返回空（扫描未推进到该位置），
                //   此时冻结 folderLoadTotal=offset 会在扫描恢复后永久挡住分页。
                //   仅在无相关扫描进行时才视为加载完。
                console.warn(`[分页诊断] 空批次！ folder=${folderPath} offset=${folderLoadOffset} 冻结前total=${folderLoadTotal} 后端result.total=${result.total}`);
                if (!_scanActiveFor(folderPath)) folderLoadTotal = folderLoadOffset;
                _showLoadMoreIndicator(false);
                return;
            }

            // ★ 记录追加前的 filteredImages 长度，以便精确取出新增部分
            const prevFilteredLength = filteredImages.length;

            // ★ 按 id 去重后追加：与 _scanStreamLoad 并发时可能从同一 offset 重复取回，
            //   不去重会在下一次 applyCurrentFilter 的 _dedupImages 中集中收缩
            //   （表现为"已加载数量骤降"，如 16364 → 8864）。offset 仍按后端
            //   返回条数推进，保证与后端分页位置一致。
            const existIDs = new Set(images.map(i => i.id).filter(Boolean));
            const fresh = result.images.filter(i => !i.id || !existIDs.has(i.id));
            images.push(...fresh);
            folderLoadTotal = result.total;
            folderLoadOffset += result.images.length;
            // ★ 诊断（常开）：每批的 offset/total/返回数/去重丢弃数,定位"加载数 < 文件夹总数"
            console.log(`[分页诊断] batch: offset=${folderLoadOffset}/${folderLoadTotal} 返回=${result.images.length} 新增=${fresh.length} 重复丢弃=${result.images.length - fresh.length} images=${images.length} filtered=${filteredImages.length}`);

            const normFolder = (folderPath || '').replace(/\\/g, '/');
            folderCacheMeta[normFolder] = { total: result.total };

            invalidatePathIndex();
            applyCurrentFilter();
            updateImageCount();

            if (currentLayout === 'masonry') {
                const newFiltered = filteredImages.slice(prevFilteredLength);
                if (newFiltered.length > 0) appendImageCards(newFiltered);
            } else if (currentLayout === 'pinterest') {
                const newFiltered = filteredImages.slice(prevFilteredLength);
                if (newFiltered.length > 0) appendImageCards(newFiltered);
            } else if (currentLayout === 'list') {
                const newFiltered = filteredImages.slice(prevFilteredLength);
                if (newFiltered.length > 0) appendImageCards(newFiltered);
            } else {
                const newFiltered = filteredImages.slice(prevFilteredLength);
                if (newFiltered.length > 0) appendImageCards(newFiltered);
                _prewarmThumbnails(filteredImages, 0, prevFilteredLength);
            }


        } catch (err) {
            console.warn('[Gallery] 增量加载文件夹图片失败:', err.message);
            _showLoadMoreIndicator(false);
        } finally {
            // ★ 修复：只有当本次加载仍属于当前文件夹时才重置 isLoadingMoreFolder 和调度后续，
            //   否则会错误地重置新文件夹正在进行的 loadMore 状态，或为新文件夹误调度 followup。
            if (folderPath === currentFolderFilter) {
                isLoadingMoreFolder = false;
                // 重置节流时间戳，允许下次合法触发
                _lastScrollCheckTime = 0;
                if (folderLoadTotal <= 0 || folderLoadOffset < folderLoadTotal ||
                    _scanActiveFor(folderPath)) {
                    // 还有更多（或扫描仍在推进，total 还会涨）：保持底部提示显示，等用户继续滚动/自动加载下一批
                    scheduleLoadMoreFollowup();
                    // ★ total<=0 的死锁修复：后端瞬时返回 Total 0（幽灵清理/重扫期间）时，
                    //   checkLoadMoreOnScroll 会在 folderLoadTotal===0 处直接返回，
                    //   followup 永远空转而指示器永不隐藏。此时先隐藏指示器，
                    //   等扫描推进后 _scheduleScanStreaming 会重新拉取。
                    if (folderLoadTotal <= 0) {
                        _showLoadMoreIndicator(false);
                    }
                } else {
                    // 已全部加载完成：隐藏底部提示
                    _showLoadMoreIndicator(false);
                }
            } else {
                // 文件夹已切换，隐藏旧文件夹的底部提示
                _showLoadMoreIndicator(false);
            }
        }
    }

    // 底部"加载更多"提示：显示在网格末尾，提示用户下方还在加载
    function _showLoadMoreIndicator(show, progressText) {
        if (!loadMoreIndicator) return;
        loadMoreIndicator.style.display = show ? 'flex' : 'none';
        // ★ 大文件夹进度：显示"已加载 X / Y"，让 99k 级文件夹的分页进度可感知
        if (show) {
            const span = loadMoreIndicator.querySelector('span');
            if (span) {
                span.textContent = progressText ||
                    (window.I18n && window.I18n.t ? window.I18n.t('gallery.loading_more') : '正在加载更多图片...');
            }
        }
    }
    function _loadMoreProgressText() {
        if (folderLoadTotal > 0) {
            return `${window.I18n && window.I18n.t ? window.I18n.t('gallery.loading_more_progress') : '正在加载更多图片'} ${folderLoadOffset} / ${folderLoadTotal}...`;
        }
        return window.I18n && window.I18n.t ? window.I18n.t('gallery.loading_more') : '正在加载更多图片...';
    }

    // ★ 流式补图调度（模块级计时器）：导入/扫描期间，当前打开的文件夹按 scan:batch
    //   节流地触发 _scanStreamLoad 增量追加，避免等 scan:complete 才一次性刷新。
    //   300ms 合并，防 scan:batch 洪泛反复重查。
    let _scanStreamTimer = null;
    function _scheduleScanStreaming() {
        if (_scanStreamTimer) return;
        _scanStreamTimer = setTimeout(() => {
            _scanStreamTimer = null;
            if (!currentFolderFilter) return;
            // 全量加载交给滚动；这里只在"还没全量加载完"时补拉下一批
            // （扫描期间 offset>=total 可能只是门槛过期，仍要补拉）
            if (folderLoadTotal > 0 && folderLoadOffset >= folderLoadTotal &&
                !_scanActiveFor(currentFolderFilter)) return;
            _scanStreamLoad();
        }, 300);
    }

    // 流式补图：从当前已加载偏移取下一批追加。网格为空/占位（导入中途打开且首屏为 0）时
    // 走 render() 全量渲染（会清掉占位），否则走 appendImageCards 增量追加，避免重复重建/跳动。
    let _scanStreamBusy = false;
    async function _scanStreamLoad() {
        if (_scanStreamBusy) return;
        const folderPath = currentFolderFilter;
        if (!folderPath || isLoadingMoreFolder) return;
        _scanStreamBusy = true;
        const normFolder = folderPath.replace(/\\/g, '/');
        try {
            const result = await loadImagesFromServer(folderPath, folderLoadOffset, FOLDER_FETCH_BATCH);
            if (folderPath !== currentFolderFilter) return; // 等待期间切走了
            if (result.images.length === 0) {
                folderCacheMeta[normFolder] = { total: result.total };
                return;
            }
            const existIDs = new Set(images.map(i => i.id).filter(Boolean));
            const added = result.images.filter(i => i.id && !existIDs.has(i.id));
            folderLoadTotal = result.total;
            folderCacheMeta[normFolder] = { total: result.total };
            if (added.length === 0) {
                // ★ 不能把 offset 跳到 total：批次去重后全为重复（前端计数与
                //   后端位置漂移，导入期常见）不代表后端没有更多了——跳过去
                //   分页就永久失效（表现为"导入后无法继续滚动、不会加载，
                //   必须刷新"）。按后端实际返回条数推进即可。
                folderLoadOffset += result.images.length;
                updateImageCount();
                return;
            }
            images.push(...added);
            // ★ offset 必须按后端实际返回条数推进（与上面"全为重复"分支一致）。
            //   旧代码按 added.length 推进：部分重复的批次会让前端 offset 落后于
            //   后端位置，下一批重叠重取 → 偏移漂移累积，最终 offset 到达 total
            //   时仍有真实条目没加载过（表现为"到底了但已加载数 < 文件夹计数"）。
            folderLoadOffset += result.images.length;
            invalidatePathIndex();
            applyCurrentFilter();
            updateImageCount();
            if (galleryGrid.querySelector('.image-card')) {
                const prevFilteredLength = filteredImages.length;
                const newFiltered = filteredImages.slice(prevFilteredLength);
                if (newFiltered.length > 0) appendImageCards(newFiltered);
            } else {
                render(); // 空/占位 → 按布局全量渲染
            }
        } catch (err) {
            console.warn('[Gallery] 扫描流式补图失败:', err.message);
        } finally {
            _scanStreamBusy = false;
        }
    }

    /**
     * ★ 标签视图增量加载：按标签的图片路径分批拉取后续批次
     *   （标签结果超过首屏 FOLDER_LOOKAHEAD 时滚动触发，与文件夹分页一致）
     */
    async function loadMoreTagImages() {
        if (!currentTagFilter || isLoadingMoreFolder) return;
        if (tagLoadOffset >= tagLoadTotal) return;
        isLoadingMoreFolder = true;
        _loadMoreStartedAt = Date.now();
        _showLoadMoreIndicator(true, _loadMoreProgressText());
        trace('[分页] loadMoreFolderImages 开始: offset=' + folderLoadOffset + '/' + folderLoadTotal);
        const tagId = currentTagFilter;
        try {
            const result = await loadImagesByPaths(tagPaths, tagLoadOffset, FOLDER_FETCH_BATCH);
            if (tagId !== currentTagFilter) return; // 已切换视图，丢弃
            if (result.images.length === 0) {
                tagLoadOffset = tagLoadTotal;
                _showLoadMoreIndicator(false);
                return;
            }
            const prevFilteredLength = filteredImages.length;
            const pathSet = new Set(tagPaths);
            images.push(...result.images);
            tagLoadOffset += result.images.length;
            invalidatePathIndex();
            filteredImages = images.filter(img => pathSet.has(img.path));
            updateImageCount();

            const newFiltered = filteredImages.slice(prevFilteredLength);
            if (newFiltered.length > 0) appendImageCards(newFiltered);

            // 还有更多：保持底部提示，等用户继续滚动
            if (tagLoadOffset < tagLoadTotal) {
                scheduleLoadMoreFollowup();
            } else {
                _showLoadMoreIndicator(false);
            }
        } catch (err) {
            console.warn('[Gallery] 标签增量加载失败:', err.message);
            _showLoadMoreIndicator(false);
        } finally {
            isLoadingMoreFolder = false;
        }
    }

    /**
     * ★ 收藏视图增量加载：按收藏路径分批拉取后续批次（同标签视图）
     */
    async function loadMoreFavoritesImages() {
        if (!currentFavoriteFilter || isLoadingMoreFolder) return;
        if (favLoadOffset >= favLoadTotal) return;
        isLoadingMoreFolder = true;
        _loadMoreStartedAt = Date.now();
        _showLoadMoreIndicator(true, _loadMoreProgressText());
        trace('[分页] loadMoreFolderImages 开始: offset=' + folderLoadOffset + '/' + folderLoadTotal);
        const inFavView = currentFavoriteFilter;
        try {
            const result = await loadImagesByPaths(favPaths, favLoadOffset, FOLDER_FETCH_BATCH);
            if (!currentFavoriteFilter) return; // 已退出收藏视图，丢弃
            if (result.images.length === 0) {
                favLoadOffset = favLoadTotal;
                _showLoadMoreIndicator(false);
                return;
            }
            const prevFilteredLength = filteredImages.length;
            const pathSet = new Set(favPaths);
            images.push(...result.images);
            favLoadOffset += result.images.length;
            invalidatePathIndex();
            filteredImages = images.filter(img => pathSet.has(img.path));
            updateImageCount();

            const newFiltered = filteredImages.slice(prevFilteredLength);
            if (newFiltered.length > 0) appendImageCards(newFiltered);

            if (favLoadOffset < favLoadTotal) {
                scheduleLoadMoreFollowup();
            } else {
                _showLoadMoreIndicator(false);
            }
        } catch (err) {
            console.warn('[Gallery] 收藏增量加载失败:', err.message);
            _showLoadMoreIndicator(false);
        } finally {
            isLoadingMoreFolder = false;
        }
    }

    // ★ 重置缩略图调度器（名额/待处理/泵定时器全清）。
    //   文件夹切换（abortFolderSwitch）和同文件夹重取（filterByFolder 重建网格）都会
    //   销毁在途请求的卡片——load 事件永远不来，名额若不立即释放，账本永久占满，
    //   之后什么都不再派发（表现为"重取后全部变黑框、等多久都不出图"）。
    function resetThumbScheduler() {
        _inflightThumbs.clear();
        _pendingThumbImgs.clear();
        if (_thumbPumpTimer) { clearTimeout(_thumbPumpTimer); _thumbPumpTimer = null; }
        _lastThumbDispatchAt = performance.now();
        _scheduleThumbPump();
    }

    function abortFolderSwitch() {
        // ★ 文件夹切换取消：通知后端"遗弃"当前离开的文件夹，
        //   取消其排队中的缩略图生成（避免为已不看的内容读盘生成）
        if (currentFolderFilter && typeof WailsBridge !== 'undefined' && WailsBridge.abandonFolder) {
            try { WailsBridge.abandonFolder(currentFolderFilter); } catch (e) { /* 静默 */ }
        }
        if (folderAbortController) {
            folderAbortController.abort();
            folderAbortController = null;
        }
        // ★ 重置缩略图调度器：旧文件夹的在途请求已被后端遗弃（生成取消），
        //   名额若不立即释放，新文件夹的图片要排在 ~165 个已死请求后面
        //   （实测：新加载文件夹时一半正常一半黑框，卡一会儿才继续出图）
        resetThumbScheduler();
    }

    // ★ 后台刷新节流：记录每个文件夹上次后台刷新的时间戳，避免快速来回切换时，
    //   每个文件夹都反复"静默重查 + O(N) 扫描"，导致切多了 UI 无响应。
    let _folderRefreshLastMap = {};

    /**
     * ★ 后台异步刷新文件夹缓存：在缓存命中并渲染后，静默检查服务端是否有更新。
     *   不阻塞用户交互，刷新完成后自动替换 images 数组并重渲染画廊。
     */
    async function _refreshFolderCacheAsync(folderPath, normalizedFolder, signal, currentController) {
        // ★ 节流：同一文件夹 5 秒内不重复后台刷新（切回来想立刻看到更新时 5 秒后到位）。
        const now = Date.now();
        if (_folderRefreshLastMap[normalizedFolder] && now - _folderRefreshLastMap[normalizedFolder] < 5000) {
            return;
        }
        _folderRefreshLastMap[normalizedFolder] = now;
        try {
            const freshResult = await loadImagesFromServer(folderPath, 0, FOLDER_FETCH_BATCH);
            if (signal.aborted || folderAbortController !== currentController) return;

            const freshImages = freshResult.images;
            const freshTotal = freshResult.total;
            if (freshImages.length === 0) return;

            // 检查数据是否有变化（数量或内容）
            const currentTotal = folderCacheMeta[normalizedFolder]?.total || 0;
            let hasChanges = freshTotal !== currentTotal;
            if (!hasChanges) {
                // 进一步检查：对比第一张图片的 ID
                const cachedFirst = images.find(img => {
                    if (!img._fromServer) return false;
                    const imageFolderPath = imageFolderKey(img);
                    return imageFolderPath === normalizedFolder;
                });
                hasChanges = cachedFirst && freshImages[0] && cachedFirst.id !== freshImages[0].id;
            }

            if (!hasChanges) return; // 无变化，保留当前缓存

            console.log(`[Gallery] 后台刷新: ${normalizedFolder} 有更新 (${freshTotal}张)`);

            // ★ 替换前再次检查是否已中断（替换 images 是破坏性操作）
            if (signal.aborted || folderAbortController !== currentController) return;

            // ★ 深分页保护：用户已加载超过第一批时，绝不能把已加载子树整个擦掉
            //   重置回 500 张（表现为滚动中计数骤降 + 全量重绘闪动，之后要慢慢补回）。
            //   只校正分页元数据：total 用最新值；offset 若超过新 total（重扫描去重后
            //   总数缩小，如 16364 → 8864）则夹到 total，让分页自然收尾。
            if (folderLoadOffset > FOLDER_FETCH_BATCH) {
                console.warn(`[分页诊断] 后台刷新(深分页): freshTotal=${freshTotal} 旧total=${folderLoadTotal} offset=${folderLoadOffset} images=${images.length}`);
                folderCacheMeta[normalizedFolder] = { total: freshTotal };
                folderLoadTotal = freshTotal;
                if (folderLoadOffset > freshTotal) folderLoadOffset = freshTotal;
                updateImageCount();
                return;
            }

            // 替换 images 中的旧数据
            images = images.filter(img => {
                if (!img._fromServer) return true;
                const imageFolderPath = imageFolderKey(img);
                return !(imageFolderPath === normalizedFolder || imageFolderPath.startsWith(normalizedFolder + '/'));
            });
            // ★ dedup
                    const existIDs2 = new Set(); for (const im of images) { if (im.id) existIDs2.add(im.id); }
                    for (const im of freshImages) { if (im.id && !existIDs2.has(im.id)) { images.push(im); existIDs2.add(im.id); } };

            folderCacheMeta[normalizedFolder] = { total: freshTotal };
            folderLoadTotal = freshTotal;
            folderLoadOffset = freshImages.length;
            invalidatePathIndex();

            if (signal.aborted || folderAbortController !== currentController) return;

            // 如果当前仍然显示这个文件夹，重渲染
            const currentFilter = currentFolderFilter ? currentFolderFilter.replace(/\\/g, '/') : '';
            if (currentFilter === normalizedFolder || currentFilter.startsWith(normalizedFolder + '/')) {
                applyCurrentFilter({ includeDescendants: true });
                sortImages();
                images = _dedupImages(images);
                const displayImages = isFilteringActive ? filteredImages : images;
                if (displayImages.length > 100) {
                    if (currentLayout === 'masonry') {
                        renderMasonry(displayImages);
                    } else if (currentLayout === 'pinterest') {
                        renderPinterest(displayImages);
                    } else if (currentLayout === 'list') {
                        renderList(displayImages);
                    } else {
                        progressiveRender(displayImages);
                    }
                } else {
                    render();
                }
            }
        } catch (err) {
            // 静默失败：后台刷新不影响用户当前看到的缓存内容
            if (err.message && !err.message.includes('abort') && !err.message.includes('中断')) {
                console.log('[Gallery] 后台刷新失败（保留缓存显示）:', err.message);
            }
        }
    }

    async function filterByFolder(folderPath, folderName, options = {}) {
        favViewReturnState = null; // 手动导航作废收藏视图恢复快照
        tagViewFavOnly = false;
        suppressEmptyRestore = false; // 主动浏览即解除空白占位抑制
        const includeDescendants = options.includeDescendants !== false;
        const forceRefresh = options.forceRefresh || false;
        trace('[filterByFolder] 进入 folderPath=', folderPath, 'forceRefresh=', forceRefresh, 'includeDescendants=', includeDescendants, 'images=', images.length, 'folderCacheMetaKeys=', Object.keys(folderCacheMeta).length);

        // ★ 问题一修复：中断前一个文件夹切换请求
        abortFolderSwitch();
        // 取消正在进行的渐进渲染
        cancelProgressiveRender();
        // ★ 离开文件夹标签视图:清掉附加图片,防止混入文件夹视图
        removeFolderTagExtraImages();

        // ★ 问题一修复：切换文件夹时强制重置渲染状态
        renderedRange = { start: -1, end: -1 };
        scrollTop = 0;
        if (galleryScroll) galleryScroll.scrollTop = 0;

        // ★ 修复：切换文件夹时主动同步 containerHeight，
        //    避免 containerHeight 仍为 0（从未滚动过）或过期值，
        //    导致 renderGrid 算出 rowsPerView=0，渲染 0 张卡片，
        //    表现为图廊空白直到用户滚动才刷新。
        if (galleryScroll) containerHeight = galleryScroll.clientHeight;

        currentFolderFilter = folderPath || null;
        currentTagFilter = null;
        currentFavoriteFilter = false;
        if (typeof Sidebar !== 'undefined' && Sidebar.setFavoritesChecked) Sidebar.setFavoritesChecked(false);
        isFilteringActive = !!currentFolderFilter;
        // ★ 离开文件夹标签视图时清除附加图片集合（导航栏点文件夹时不应残留标签附加图）
        folderTagExtraPaths = null;

        // ★ 内存优化：记录本次访问的文件夹（LRU 淘汰时保留最近访问）
        noteFolderVisited(currentFolderFilter);

        // ★ 文件夹切换：通知后端当前聚焦的文件夹（从"遗弃集合"恢复其缩略图生成）
        if (currentFolderFilter && typeof WailsBridge !== 'undefined' && WailsBridge.focusFolder) {
            try { WailsBridge.focusFolder(currentFolderFilter); } catch (e) { /* 静默 */ }
        }

        // ★ 修复：切换文件夹时退出搜索模式。否则 isSearchMode/searchResults 残留，
        //   配合异步续体可能把搜索结果数组渲染进文件夹视图（显示成其它文件夹的内容）。
        if (isSearchMode || searchResults.length > 0) {
            isSearchMode = false;
            searchResults = [];
            if (typeof SearchModule !== 'undefined' && SearchModule.isSearchActive && SearchModule.isSearchActive()) {
                try { SearchModule.exitSearch(); } catch (e) { /* 搜索模块未初始化则忽略 */ }
            }
        }

        // 重置分页加载状态
        folderLoadTotal = 0;
        folderLoadOffset = 0;
        isLoadingMoreFolder = false;
        _showLoadMoreIndicator(false);

        // ★ 问题一修复：创建新的中断控制器
        folderAbortController = new AbortController();
        const signal = folderAbortController.signal;
        // ★ 修复：捕获当前控制器引用，用于 finally 块中正确判断
        const currentController = folderAbortController;

        // ★ 后端注册目录：通过 importedRoots 匹配判断，而非路径格式判断
        console.log('[filterByFolder] folderPath:', folderPath, 'importedRoots:', importedRoots.map(r => r.rootId));
        const _isRegT0 = performance.now();
        const _isRegistered = folderPath && await isServerRegisteredPath(folderPath);
        trace('[filterByFolder] isServerRegisteredPath=', _isRegistered, '耗时=', (performance.now() - _isRegT0).toFixed(0) + 'ms');
        if (_isRegistered) {
            console.log('[filterByFolder] 进入服务端路径分支:', folderPath);

            // ★ 修复：await isServerRegisteredPath 期间用户可能已切换文件夹 / 进入搜索/标签视图。
            //   旧 filterByFolder 续体此时必须放弃——否则它会清空新文件夹的图廊、按"当前"
            //   currentFolderFilter 重新过滤渲染（显示成其它文件夹/全库混合内容），并覆盖分页状态。
            if (signal.aborted || folderAbortController !== currentController) {
                console.log('[filterByFolder] 已切换视图，放弃过期续体:', folderPath);
                return;
            }

            const normalizedFolder = folderPath.replace(/\\/g, '/');

            // ★ 缓存加速：在清空画廊和显示 loading 之前，先检查内存缓存
            //   如果 images 数组中已有该文件夹数据，立即渲染，避免用户等待 RPC
            // ★ 性能修复：只在"确有此文件夹缓存元数据"时才去全量扫 images(否则缓存命中渲染不成立)。
            //   之前无条件 `images.filter` 每次点击都对全部已加载图片做 O(N) 扫描，
            //   图片多时切换文件夹明显变慢（表现为"点击子文件夹后要等好久才出现 get image"）。
            const hasFolderCache = !!(folderCacheMeta[normalizedFolder]);
            const _cachedFiltT0 = performance.now();
            const cachedImages = (!forceRefresh && hasFolderCache) ? images.filter(img => {
                if (!img._fromServer) return false;
                // ★ 与 applyCurrentFilter 使用完全相同的字段表达式 (rootId || rootPath)，
                //   否则一旦某张图 rootId 与 rootPath 不一致，缓存命中会过滤出 >0 张，
                //   而 applyCurrentFilter 却过滤成 0 → 触发"缓存命中渲染为空"自愈→ 回退 GetImages，
                //   这正是"点击当前文件夹后要等一会才出图"的根因。二者统一后永不再互相矛盾。
                //   用 imageFolderKey 缓存好的字段，避免每轮字符串替换分配(GC)。
                const imageFolderPath = imageFolderKey(img);
                return imageFolderPath === normalizedFolder || imageFolderPath.startsWith(normalizedFolder + '/');
            }) : [];
            trace('[filterByFolder] 缓存检查 hasFolderCache=', hasFolderCache, 'cachedImages=', cachedImages.length, '筛选耗时=', (performance.now() - _cachedFiltT0).toFixed(0) + 'ms');

            if (cachedImages.length > 0 && folderCacheMeta[normalizedFolder]) {
                trace('[filterByFolder] 缓存命中 → 直接渲染 folder=', normalizedFolder, '张数=', cachedImages.length);
                try {
                    // ★ 缓存命中：立即用缓存数据渲染，不显示 loading
                    folderLoadTotal = folderCacheMeta[normalizedFolder].total;
                    folderLoadOffset = cachedImages.length;
                    isLoadingMoreFolder = false;
                    const _swCachedT0 = performance.now();
                    console.log(`[Gallery] 缓存命中: ${normalizedFolder}，${cachedImages.length}/${folderLoadTotal} 张，立即渲染`);

                    applyCurrentFilter({ includeDescendants });
                    sortImages();
                    if (Gallery._finishScanLoad) Gallery._finishScanLoad(currentFolderFilter);
                    // ★ dedup before render
                    images = _dedupImages(images);

                    const displayImages = isFilteringActive ? filteredImages : images;
                    // ★ 自愈：明明缓存命中(cachedImages>0)却被 applyCurrentFilter 过滤成 0，
                    //   说明内存状态/路径匹配出了问题（正是"当前文件夹空白、后台却在处理
                    //   之前文件夹"的根因）。当作异常抛出 → 走 catch 回退服务端加载(发 GetImages)。
                    if (displayImages.length === 0 && !forceRefresh) {
                        throw new Error(`缓存命中渲染为空(${cachedImages.length}/${folderLoadTotal})，回退服务端加载`);
                    }
                    if (displayImages.length > 100) {
                        if (currentLayout === 'masonry') {
                            renderMasonry(displayImages);
                        } else if (currentLayout === 'pinterest') {
                            renderPinterest(displayImages);
                        } else if (currentLayout === 'list') {
                            renderList(displayImages);
                        } else {
                            progressiveRender(displayImages);
                        }
                    } else {
                        render();
                    }
                    clearSelection();
                    showLoading(false);
                    console.log(`[切换耗时] 缓存命中切换: ${normalizedFolder} 耗时=${(performance.now() - _swCachedT0).toFixed(0)}ms displayImages=${displayImages.length} images=${images.length} filtered=${filteredImages.length}`);

                    // ★ 异步后台刷新：不阻塞用户，检查服务端是否有更新
                    if (!forceRefresh) {
                        _refreshFolderCacheAsync(folderPath, normalizedFolder, signal, currentController);
                    }
                    return;
                } catch (err) {
                    // ★ 缓存命中渲染抛错（如含 %27/+ 等特殊字符路径在 applyCurrentFilter/sort
                    //   中出问题）会静默失败 → 既不渲染也不触发 GetImages，表现为"不出图"。
                    //   清掉过期缓存并回退到服务端加载，让 [GetImages] 重新拉取。
                    console.error('[Gallery] 缓存命中渲染失败，回退服务端加载:', err.message, err);
                    delete folderCacheMeta[normalizedFolder];
                }
            }

            // ★ 缓存未命中：显示 loading 并从服务端加载
            trace('[filterByFolder] 缓存未命中 → showLoading(true) + 走服务端 GetImages folder=', normalizedFolder);
            showLoading(true);
            try {
                // ★ 问题一修复：先清空图廊，避免显示旧内容
                _clearGrid();
                galleryGrid.className = 'gallery-grid';

                // ★ 问题三修复：如果 forceRefresh，先调用后端重新扫描
                if (forceRefresh) {
                    try {
                        if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
                            // 找到该子文件夹所属的根目录
                            let rootPath = folderPath;
                            for (const root of importedRoots) {
                                const rootId = (root.rootId || '').replace(/\\/g, '/');
                                if (normalizedFolder === rootId || normalizedFolder.startsWith(rootId + '/')) {
                                    rootPath = root.rootId;
                                    break;
                                }
                            }
                            await WailsBridge.rescanFolder(rootPath);
                            console.log('[Gallery] 强制重新扫描完成:', rootPath);
                            delete folderCacheMeta[normalizedFolder];
                        }
                    } catch (err) {
                        console.warn('[Gallery] 强制重新扫描失败:', err.message);
                    }
                }

                console.log('[filterByFolder] 缓存未命中，调用 loadImagesFromServer:', normalizedFolder);
                const _swRpcT0 = performance.now();
                const firstResult = await loadImagesFromServer(folderPath, 0, FOLDER_FETCH_BATCH);
                console.log(`[切换耗时] GetImages RPC: ${(performance.now() - _swRpcT0).toFixed(0)}ms returned=${firstResult.images.length} total=${firstResult.total} images=${images.length}`);
                trace('[filterByFolder] GetImages 返回: returned=', firstResult.images.length, 'total=', firstResult.total, '返回耗时=', ((performance.now() - _swRpcT0).toFixed(0)) + 'ms');

                // ★ 修复：await 返回后立即检查中断，避免被中断的旧文件夹请求
                //   覆盖新文件夹的 folderLoadTotal/folderLoadOffset/folderCacheMeta，
                //   导致新文件夹分页状态错乱、触发错误的增量加载。
                if (signal.aborted) {
                    console.log('[Gallery] 文件夹切换已中断（首次加载后）');
                    return;
                }

                let serverImages = firstResult.images;
                folderLoadTotal = firstResult.total;
                console.log('[filterByFolder] loadImagesFromServer 返回:', serverImages.length, '张, total:', folderLoadTotal);
                console.log('[filterByFolder] 第一张图片数据:', serverImages[0] ? JSON.stringify(serverImages[0]) : '无');
                // ★ 使用实际返回数量，而非固定批次大小，避免跳过数据
                folderLoadOffset = serverImages.length;
                isLoadingMoreFolder = false;
                // ★ 即将重建网格替换 images：在途请求的卡片会被销毁（load 事件永不触发），
                //   先重置调度器名额，否则账本卡满、此后不再派发（重取后全屏黑框）。
                resetThumbScheduler();

                // ★ 保存缓存元数据
                folderCacheMeta[normalizedFolder] = { total: firstResult.total };

                // ★ 后端返回 0 张图片时
                if (serverImages.length === 0 && await isServerRegisteredPath(folderPath)) {
                    // ★ 修复：isServerRegisteredPath 也是 await，返回后需再次检查中断
                    if (signal.aborted) {
                        console.log('[Gallery] 文件夹切换已中断（isServerRegisteredPath 后）');
                        return;
                    }
                    if (folderLoadTotal > 0) {
                        // total > 0 说明后端知道有图但暂未返回 → 监听 scan:complete 事件而非轮询
                        showScanningPlaceholder();
                        await new Promise(resolve => {
                            let resolved = false;
                            const finish = () => {
                                if (resolved) return;
                                resolved = true;
                                resolve();
                            };
                            // ★ 修复：不能在 finish 里调用 EventsOff('scan:complete')——
                            //   它会连同初始化时注册的主处理器（252 行，负责扫描后自动刷新
                            //   当前文件夹）一起移除，导致此后扫描完成不再自动刷新，只能手动刷新。
                            //   这里靠 resolved 标志去重即可，残留监听器是无害的空操作。
                            if (window.runtime && window.runtime.EventsOn) {
                                window.runtime.EventsOn('scan:complete', (data) => {
                                    const scanRoot = ((data && data.rootPath) || '').replace(/\\/g, '/');
                                    const fp = (folderPath || '').replace(/\\/g, '/');
                                    if (scanRoot === '' || fp === scanRoot || fp.startsWith(scanRoot + '/')) {
                                        finish();
                                    }
                                });
                            }
                            // 兜底超时
                            setTimeout(finish, 20000);
                        });
                        if (signal.aborted) return;
                        const retryResult = await loadImagesFromServer(folderPath, 0, FOLDER_FETCH_BATCH);

                        // ★ 修复：重试加载返回后也需检查中断
                        if (signal.aborted) {
                            console.log('[Gallery] 文件夹切换已中断（重试加载后）');
                            return;
                        }

                        serverImages = retryResult.images;
                        folderLoadTotal = retryResult.total;
                        folderLoadOffset = serverImages.length;
                        folderCacheMeta[normalizedFolder] = { total: retryResult.total };
                        if (serverImages.length === 0) {
                            showLoading(false);
                            _harvestGridCards();
                            galleryGrid.innerHTML = `
                                <div class="folder-empty">
                                    <div class="folder-empty-icon"><span class="icon icon-warning"></span></div>
                                    <p class="folder-empty-text">图片加载超时</p>
                                    <p class="folder-empty-hint">请点击 <span class="icon icon-refresh"></span> 刷新按钮重试</p>
                                </div>`;
                            galleryGrid.className = 'gallery-grid';
                            updateImageCount();
                            return;
                        }
                    }
                    // total === 0：后端无数据，不轮询；后台扫描完成后 scan:complete 事件会自动刷新
                }

                // ★ 问题一修复：检查是否已被中断
                if (signal.aborted) {
                    console.log('[Gallery] 文件夹切换已中断');
                    return;
                }

                // 移除该 rootPath 旧的后端图片，避免重复
                images = images.filter(img => {
                    if (!img._fromServer) return true;
                    const imgRoot = (img.rootPath || '').replace(/\\/g, '/');
                    const imgFolder = (img.folder || '').replace(/\\/g, '/');
                    const imageFolderPath = imgFolder ? `${imgRoot}/${imgFolder}` : imgRoot;
                    return !(imageFolderPath === normalizedFolder || imageFolderPath.startsWith(normalizedFolder + '/'));
                });

                if (serverImages.length > 0) {
                    // ★ dedup: prevent duplicate IDs
                    const existingIDs = new Set(); for (const img of images) { if (img.id) existingIDs.add(img.id); }
                    for (const img of serverImages) { if (img.id && !existingIDs.has(img.id)) { images.push(img); existingIDs.add(img.id); } };
                }

                // ★ 修复：images 数组被过滤/追加后，使路径索引失效
                invalidatePathIndex();

                // ★ global dedup: remove any remaining duplicate entries by id
                images = _dedupImages(images);

                // ★ 问题一修复：再次检查是否已被中断
                if (signal.aborted) {
                    console.log('[Gallery] 文件夹切换已中断（合并后）');
                    return;
                }

                const _swMergeT0 = performance.now();
                applyCurrentFilter({ includeDescendants });
                sortImages();
                const _swMergeMs = performance.now() - _swMergeT0;
                trace('[filterByFolder] 合并+过滤+排序完成 applyCurrentFilter+sortImages=', _swMergeMs.toFixed(0) + 'ms', 'displayImages=', (isFilteringActive ? filteredImages : images).length, 'images=', images.length, 'filtered=', filteredImages.length);
                // 标记加载完成，防止同一次 scan 的 complete 事件触发重复刷新
                if (Gallery._finishScanLoad) Gallery._finishScanLoad(currentFolderFilter);

                const displayImages = isFilteringActive ? filteredImages : images;
                const _swRenderT0 = performance.now();
                if (displayImages.length > 100) {
                    if (currentLayout === 'masonry') {
                        renderMasonry(displayImages);
                    } else if (currentLayout === 'pinterest') {
                        renderPinterest(displayImages);
                    } else if (currentLayout === 'list') {
                        renderList(displayImages);
                    } else {
                        // ★ DOM/GC 优化：grid 布局用虚拟化 renderGrid(只渲染视口+缓冲行)，
                        //   替代 progressiveRender(一次性创建全部卡片)。大文件夹下 progressiveRender
                        //   会让 DOM 膨胀、GC 停顿加剧("用久变卡")。
                        renderGrid(displayImages);
                    }
                } else {
                    render();
                }
                const _swRenderMs = performance.now() - _swRenderT0;
                console.log(`[切换耗时] 切换完成: ${normalizedFolder} 渲染后 displayImages=${displayImages.length} images=${images.length} filtered=${filteredImages.length} folderCacheMeta=${Object.keys(folderCacheMeta).length} | filter+sort=${_swMergeMs.toFixed(0)}ms render=${_swRenderMs.toFixed(0)}ms`);
                trace('[filterByFolder] 渲染完成 render=', _swRenderMs.toFixed(0) + 'ms', 'displayImages=', displayImages.length, 'layout=', currentLayout);
                if (displayImages.length === 0) {
                    trace('[filterByFolder] 空视图! displayImages=0 但 images=', images.length, '→ 图廊会显示"加载中/无图"。诊断: currentFolder=', normalizedFolder);
                }
                // ★ 持久化最后浏览的文件夹（手机端重开页面时自动恢复）
                if (folderPath && typeof Storage !== 'undefined' && Storage.setSetting) {
                    lastLoadedFolderPath = folderPath;
                    lastFolderRestoreAttempted = false; // 重新武装空态自愈
                    try { Storage.setSetting('lastFolder', folderPath); } catch (e) { /* 静默 */ }
                }
            } finally {
                showLoading(false);
                // ★ 修复：使用闭包捕获的 currentController 判断是否是当前请求
                if (folderAbortController === currentController) {
                    folderAbortController = null;
                }
            }

            clearSelection();
            return;
        }

        // 前端本地导入目录维持原逻辑
        applyCurrentFilter({ includeDescendants });
        sortImages();
        
        await lazyLoadFolder(folderPath, isFilteringActive ? filteredImages : images);

        // ★ 修复：lazyLoadFolder 会多轮 setTimeout 让出主线程，期间用户可能已切换文件夹。
        //   过期续体必须放弃，并用"当前"数据重新取 displayImages，否则会用旧文件夹的数组
        //   重新渲染，覆盖新文件夹的图廊（表现为显示其它文件夹内容，刷新才恢复）。
        if (signal.aborted || folderAbortController !== currentController) {
            console.log('[filterByFolder] 已切换文件夹，放弃本地路径过期续体:', folderPath);
            return;
        }
        const displayImages = isFilteringActive ? filteredImages : images;

        if (displayImages.length > 100) {
            if (currentLayout === 'masonry') {
                renderMasonry(displayImages);
            } else if (currentLayout === 'pinterest') {
                renderPinterest(displayImages);
            } else if (currentLayout === 'list') {
                renderList(displayImages);
            } else {
                progressiveRender(displayImages, {
                    folderPath: folderPath || ''
                });
            }
        } else {
            render();
        }
        
        clearSelection();
    }

    // ★ 标签/收藏视图竞态令牌:await 期间用户切走视图时,旧续体放弃渲染
    let tagViewSeq = 0;

    // 移除文件夹标签视图的"附加图片"(手动打标签但不在文件夹内的图),
    // 避免它们永久混入 images 全集(全量视图/其它过滤视图不该看到)
    function removeFolderTagExtraImages() {
        if (images.some(img => img._folderTagExtra)) {
            images = images.filter(img => !img._folderTagExtra);
            invalidatePathIndex();
        }
    }

    async function filterByTag(tagId) {
        favViewReturnState = null; // 手动导航作废收藏视图恢复快照
        tagViewFavOnly = false;
        // ★ 修复：进入标签视图前中断进行中的文件夹加载，
        //   否则旧 filterByFolder 续体会在标签视图上渲染文件夹内容（显示错乱）
        abortFolderSwitch();
        cancelProgressiveRender();

        currentTagFilter = tagId;
        currentFavoriteFilter = false;
        if (typeof Sidebar !== 'undefined' && Sidebar.setFavoritesChecked) Sidebar.setFavoritesChecked(false);
        currentFolderFilter = null;
        isFilteringActive = true;
        // ★ 进入标签视图时清掉上一个视图可能残留的"加载更多"指示器 / 加载态
        _showLoadMoreIndicator(false);
        isLoadingMoreFolder = false;

        // ★ 即时视觉反馈：清空格子 + 显示加载中
        showLoading(true);
        _clearGrid();
        galleryGrid.className = 'gallery-grid';
        scrollTop = 0;
        if (galleryScroll) galleryScroll.scrollTop = 0;
        renderedRange = { start: -1, end: -1 };

        const mySeq = ++tagViewSeq;
        const stale = () => mySeq !== tagViewSeq;

        try {
            const taggedPaths = await Storage.getImagesForTag(tagId);
            if (stale()) return; // 用户已切换到其它标签/视图,放弃本次渲染

            // ★ 文件夹标签：文件夹内容 ∪ 手动标记的图片（image_tags 关联）。
            //   修复：把图片手动打上该标签后，标签视图也显示它们，而不仅是文件夹本身。
            if (taggedPaths && taggedPaths.linkedFolder) {
                currentTagFilter = null;
                // 先清除上次的附加图片集合，避免串台
                folderTagExtraPaths = null;
                const manualPaths = taggedPaths.manualPaths || [];
                const normFolder = String(taggedPaths.linkedFolder).replace(/\\/g, '/');
                // 手动标记中不在该文件夹路径下的图片，作为附加部分合并展示
                const extraPaths = manualPaths.filter(p => {
                    const n = String(p).replace(/\\/g, '/');
                    return !(n === normFolder || n.startsWith(normFolder + '/'));
                });
                // 先把附加图片加载进 images，供 applyCurrentFilter 过滤保留
                if (extraPaths.length > 0) {
                    try {
                        if (stale()) return;
                        const extra = await loadImagesByPaths(extraPaths, 0, extraPaths.length);
                        // ★ 去重 push:反复进出同一标签视图不会重复累积
                        const existPaths = new Set(images.map(i => i.path));
                        const newExtra = (extra.images || []).filter(i => !existPaths.has(i.path));
                        newExtra.forEach(i => { i._folderTagExtra = true; });
                        images.push(...newExtra);
                        invalidatePathIndex();
                    } catch (err) {
                        console.warn('[Gallery] 文件夹标签附加图片加载失败:', err);
                    }
                }
                // 文件夹过滤（filterByFolder 会清除 folderTagExtraPaths，需在其后重建视图）
                await filterByFolder(taggedPaths.linkedFolder, null, { forceRefresh: false });
                // ★ 陈旧续体守卫：await 期间用户可能已切到其它视图，
                //   此时当前文件夹不再是本标签的文件夹，放弃重建，避免覆盖新视图。
                const normNow = String(currentFolderFilter || '').replace(/\\/g, '/');
                if (!stale() && normNow === normFolder && folderTagExtraPaths === null) {
                    folderTagExtraPaths = new Set(extraPaths);
                    applyCurrentFilter();
                    sortImages();
                    const displayImages = filteredImages;
                    if (displayImages.length > 100) {
                        if (currentLayout === 'masonry') {
                            renderMasonry(displayImages);
                        } else if (currentLayout === 'pinterest') {
                            renderPinterest(displayImages);
                        } else if (currentLayout === 'list') {
                            renderList(displayImages);
                        } else {
                            progressiveRender(displayImages);
                        }
                    } else {
                        render();
                    }
                }
                currentTagFilter = tagId;
                return;
            }

            if (taggedPaths.length === 0) {
                filteredImages = [];
                render();
                return;
            }

            // ★ 记录标签分页状态，供滚动增量加载（标签结果超过首屏数量时按路径分批拉取）
            tagPaths = taggedPaths;
            tagLoadTotal = taggedPaths.length; // 兜底：路径数
            tagLoadOffset = 0;

            // ★ 精准查询：只向 Go 请求标签关联的图片路径，而非全量
            const firstResult = await loadImagesByPaths(taggedPaths, 0, FOLDER_LOOKAHEAD);
            if (stale()) return;
            const tagImages = firstResult.images;
            // ★ 总数用后端返回的真实图片数：路径数可能 > 可加载图片数（部分文件已删/不在库），
            //   若用路径数，offset 永远 < total，底部"加载中"会一直卡住。
            if (firstResult.total > 0) tagLoadTotal = firstResult.total;
            tagLoadOffset = tagImages.length;

            // 移除已有 server 同路径旧条目，避免重复；保留非 server 图片
            const pathSet = new Set(taggedPaths);
            images = images.filter(img => !(img._fromServer && pathSet.has(img.path)));

            if (tagImages.length > 0) {
                images.push(...tagImages);
            }
            invalidatePathIndex();

            filteredImages = images.filter(img => pathSet.has(img.path));
            sortImages();

            // 分页加载大量标签图片时，用渐进式渲染避免卡顿
            if (filteredImages.length > 100) {
                progressiveRender(filteredImages, { folderPath: '' });
            } else {
                render();
            }

            clearSelection();
        } catch (err) {
            console.error('[Gallery] 标签过滤失败:', err);
            render();
        } finally {
            showLoading(false);
        }
    }

    // ★ 进入收藏视图前记住来源视图,取消勾选时恢复(否则会掉进"全部图片")
    let favViewReturnState = null;
    let suppressEmptyRestore = false; // 主动回到空白占位后,阻止空态自愈自动拉回文件夹

    // ★ 标签视图内的"仅显示收藏"交集开关:勾选 = 只看 当前标签 ∩ 收藏,不切走视图
    let tagViewFavOnly = false;

    async function filterByFavorites(onlyFavorites) {
        // ★ 标签视图内:在当前标签的图片范围内筛选收藏(取消勾选即恢复标签全部),
        //   不再切换到全局收藏视图(原行为会让标签上下文丢失/内容全部消失)
        if (currentTagFilter) {
            tagViewFavOnly = !!onlyFavorites;
            if (tagViewFavOnly && favoriteCacheDirty) {
                await refreshFavoriteCache();
            }
            applyCurrentFilter();
            sortImages();
            render();
            return;
        }
        if (!onlyFavorites) {
            currentTagFilter = null;
            currentFavoriteFilter = false;
            // 退出收藏视图:清理分页状态,释放路径数组
            favPaths = [];
            favLoadTotal = 0;
            favLoadOffset = 0;
            if (typeof Sidebar !== 'undefined' && Sidebar.setFavoritesChecked) Sidebar.setFavoritesChecked(false);
            // ★ 恢复进入收藏视图前的视图(文件夹),而不是显示全部图片
            const ret = favViewReturnState;
            favViewReturnState = null;
            if (ret && ret.folder) {
                await filterByFolder(ret.folder, null, { forceRefresh: false });
                return;
            }
            // ★ 无来源文件夹(用户没浏览过文件夹,直接在标签页勾选收藏):
            //   回到初始空白占位页,而不是把收藏视图加载进内存的图片显示出来
            isFilteringActive = false;
            filteredImages = [];
            suppressEmptyRestore = true; // 阻止空态自愈把最后的文件夹拉回来
            clearSelection();
            _clearGrid();
            showGalleryPlaceholder(I18n.t('gallery.placeholder'));
            updateImageCount();
            return;
        }
        // ★ 修复：进入收藏视图前中断进行中的文件夹加载（同 filterByTag）
        abortFolderSwitch();
        cancelProgressiveRender();
        removeFolderTagExtraImages();
        // ★ 记录来源视图(文件夹),供取消勾选时恢复
        favViewReturnState = { folder: currentFolderFilter };

        currentTagFilter = null;
        currentFavoriteFilter = true;
        currentFolderFilter = null;
        isFilteringActive = true;
        // ★ 进入收藏视图时清掉上一个视图可能残留的"加载更多"指示器 / 加载态
        _showLoadMoreIndicator(false);
        isLoadingMoreFolder = false;

        // ★ 即时视觉反馈
        showLoading(true);
        _clearGrid();
        galleryGrid.className = 'gallery-grid';
        scrollTop = 0;
        if (galleryScroll) galleryScroll.scrollTop = 0;
        renderedRange = { start: -1, end: -1 };

        try {
            const favPathList = await Storage.getAllFavorites();

            if (favPathList.length === 0) {
                filteredImages = [];
                render();
                return;
            }

            // ★ 记录收藏分页状态，供滚动增量加载
            favPaths = favPathList;
            favLoadTotal = favPathList.length; // 兜底：路径数
            favLoadOffset = 0;

            // ★ 精准查询：只向 Go 请求收藏的图片路径
            const firstResult = await loadImagesByPaths(favPathList, 0, FOLDER_LOOKAHEAD);
            const favImages = firstResult.images;
            // ★ 总数用后端返回的真实图片数：收藏路径数可能 > 可加载图片数（部分文件已删/不在库），
            //   若用路径数，offset 永远 < total，底部"加载中"会一直卡住。
            if (firstResult.total > 0) favLoadTotal = firstResult.total;
            favLoadOffset = favImages.length;

            const pathSet = new Set(favPathList);
            images = images.filter(img => !(img._fromServer && pathSet.has(img.path)));

            if (favImages.length > 0) {
                images.push(...favImages);
            }
            invalidatePathIndex();

            filteredImages = images.filter(img => pathSet.has(img.path));
            sortImages();

            if (filteredImages.length > 100) {
                progressiveRender(filteredImages, { folderPath: '' });
            } else {
                render();
            }

            clearSelection();
        } catch (err) {
            console.error('[Gallery] 收藏过滤失败:', err);
            render();
        } finally {
            showLoading(false);
        }
    }

    async function clearFilters() {
        favViewReturnState = null;
        tagViewFavOnly = false;
        currentFolderFilter = null;
        currentTagFilter = null;
        currentFavoriteFilter = false;
        removeFolderTagExtraImages();
        if (typeof Sidebar !== 'undefined' && Sidebar.setFavoritesChecked) Sidebar.setFavoritesChecked(false);
        isFilteringActive = false;
        // ★ 重置标签分页状态
        tagPaths = [];
        tagLoadTotal = 0;
        tagLoadOffset = 0;
        // ★ 重置收藏分页状态
        favPaths = [];
        favLoadTotal = 0;
        favLoadOffset = 0;
        // ★ 不复制数组，直接引用
        filteredImages = images;
        sortImages();
        
        // 如果没有任何文件夹被加载过，不自动加载全部
        const hasAnyLoaded = images.some(img => img._loaded);
        if (!hasAnyLoaded) {
            _clearGrid();
            galleryGrid.className = 'gallery-grid';
            showGalleryPlaceholder('请点击左侧文件夹来浏览图片');
            updateImageCount();
            return;
        }
        
        render();
    }

    // ==================== 排序 ====================

    function sortImages() {
        // ★ 就地排序，避免复制整个数组
        const arr = isFilteringActive ? filteredImages : images;

        switch (sortOrder) {
            case 'name-asc':
                arr.sort((a, b) => a.name.localeCompare(b.name));
                break;
            case 'name-desc':
                arr.sort((a, b) => b.name.localeCompare(a.name));
                break;
            case 'folder-asc':
                arr.sort((a, b) => (a.folder || '').localeCompare(b.folder || '') || a.name.localeCompare(b.name));
                break;
            case 'folder-desc':
                arr.sort((a, b) => (b.folder || '').localeCompare(a.folder || '') || a.name.localeCompare(b.name));
                break;
            case 'date-desc':
                arr.sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0));
                break;
            case 'date-asc':
                arr.sort((a, b) => (a.lastModified || 0) - (b.lastModified || 0));
                break;
            case 'size-desc':
                arr.sort((a, b) => (b.size || 0) - (a.size || 0));
                break;
            case 'size-asc':
                arr.sort((a, b) => (a.size || 0) - (b.size || 0));
                break;
        }

        // ★ 排序后路径索引失效
        invalidatePathIndex();
        // ★ 排序后渲染范围失效，强制虚拟滚动下一次重新计算
        renderedRange = { start: -1, end: -1 };
    }

    // ==================== 渲染 ====================

    /**
     * ★ 扫描中占位：在画廊中央显示"正在扫描文件夹..."，替代"没有图片"
     */
    function showScanningPlaceholder() {
        hideGalleryPlaceholder();
        _harvestGridCards();
        galleryGrid.innerHTML = `
            <div class="folder-empty">
                <div class="folder-empty-icon">⏳</div>
                <p class="folder-empty-text">${I18n.t("gallery.folder_empty")}</p>
                <p class="folder-empty-hint">${I18n.t("gallery.folder_empty_hint")}</p>
            </div>`;
        galleryGrid.className = 'gallery-grid';
        updateImageCount();
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }


    // ★ 按 ID 去重：清理已存在的重复图片条目
    function _dedupImages(arr) {
        if (!Array.isArray(arr) || arr.length === 0) return arr;
        // ★ DOM/GC 优化：绝大多数时候 images 已经去重(合并时会按 id 判重)。
        //   旧实现无论有无重复都 `arr.filter` 重建整个数组 —— 大数组(数千张)每次
        //   切换/渲染都分配一个新数组 + Set,长会话累积成 GC 停顿。这里只在实际
        //   发现重复时才才新建数组;无重复直接复用原数组(零分配)。
        const seen = new Set();
        let changed = false;
        for (let i = 0; i < arr.length; i++) {
            const item = arr[i];
            const key = item.id || item.path;
            if (!key || seen.has(key)) { changed = true; continue; }
            seen.add(key);
        }
        if (!changed) return arr;
        // ★ 诊断（常开）：去重发生收缩,打印数量与重复样例,定位"已加载数骤降"
        const dupKeys = [];
        const seenDiag = new Set();
        for (let i = 0; i < arr.length; i++) {
            const key = arr[i].id || arr[i].path;
            if (seenDiag.has(key)) { if (dupKeys.length < 5) dupKeys.push(key + '@' + i); }
            else seenDiag.add(key);
        }
        console.warn(`[分页诊断] _dedupImages 收缩: ${arr.length} → 预计${(() => { const s = new Set(); let n = 0; for (const it of arr) { const k = it.id || it.path; if (k && !s.has(k)) { s.add(k); n++; } } return n; })()} 重复样例:`, dupKeys);
        const out = [];
        const seenOut = new Set();
        for (let i = 0; i < arr.length; i++) {
            const item = arr[i];
            const key = item.id || item.path;
            if (!key || seenOut.has(key)) continue;
            seenOut.add(key);
            out.push(item);
        }
        console.warn(`[分页诊断] _dedupImages 完成: ${arr.length} → ${out.length}`);
        return out;
    }
    function render() {
        // ★ auto-dedup: remove duplicate entries by id/path
        images = _dedupImages(images);
        filteredImages = _dedupImages(filteredImages);
        // ★ 内存优化：超上限时淘汰旧文件夹的服务端图片（保留当前/最近访问的文件夹）
        pruneImagesCache();
        const displayImages = isFilteringActive ? filteredImages : images;
        if (displayImages.length === 0 && images.length > 0) {
            // ★ 诊断：拿到了图但过滤后为 0 → 打印匹配信息，定位"数据没匹配上"还是"状态被覆盖"
            const normF = (currentFolderFilter || '').replace(/\\/g, '/');
            let matchCount = 0;
            const samples = [];
            for (let i = 0; i < images.length && samples.length < 3; i++) {
                const im = images[i];
                const ir = (im.rootId || im.rootPath || '').replace(/\\/g, '/');
                const iff = (im.folder || '').replace(/\\/g, '/');
                const fp = iff ? `${ir}/${iff}` : ir;
                if (normF && (fp === normF || fp.startsWith(normF + '/'))) { matchCount++; }
                else if (samples.length < 3) { samples.push({ root: ir, folder: iff, id: im.id, path: im.path }); }
            }
            console.warn(`[render] 空视图诊断: currentFolder=${JSON.stringify(normF)} images=${images.length} filtered=${filteredImages.length} 匹配=${matchCount} 不匹配样本=${JSON.stringify(samples)}`);
        }
        console.log('[render] 被调用，displayImages.length:', displayImages.length, 'isFilteringActive:', isFilteringActive);

        // 渲染前刷新收藏缓存（异步，不阻塞渲染）
        if (favoriteCacheDirty) {
            refreshFavoriteCache();
        }

        if (displayImages.length === 0) {
            // ★ 自愈/恢复：应显示某个视图却空了。
            //   a) 启动后首次空态：恢复上次浏览的文件夹（手机重开页面直接回到原位置）
            //   b) 会话中 currentFolderFilter 被竞态重置成 null（表现为"莫名没有图片"）：
            //      自动重新加载最后文件夹一次，用户手动退出文件夹视图（点击根/全部）不受影响——
            //      那会先走 filterByFolder(null) 更新 lastLoadedFolderPath 之前的渲染路径，
            //      且恢复只触发一次。
            const inRootView = !currentFolderFilter && !currentTagFilter && !currentFavoriteFilter && !isSearchMode;
            if (inRootView && !suppressEmptyRestore && lastLoadedFolderPath && !lastFolderRestoreAttempted && !lastFolderRestoring) {
                lastFolderRestoreAttempted = true;
                lastFolderRestoring = true;
                console.log('[Gallery] 空态自愈：重新加载最后浏览的文件夹', lastLoadedFolderPath);
                filterByFolder(lastLoadedFolderPath, '', {}).finally(() => { lastFolderRestoring = false; });
                return;
            }
            if (currentFolderFilter) {
                hideGalleryPlaceholder();
                _harvestGridCards();
                galleryGrid.innerHTML = `
                    <div class="folder-empty">
                        <div class="folder-empty-icon"><span class="icon icon-folder"></span></div>
                        <p class="folder-empty-text" data-i18n="gallery.folder_empty">图片可能加载中，请稍等</p>
                        <p class="folder-empty-hint" data-i18n="gallery.folder_empty_hint">图片较多或硬盘较慢时可能需要一些时间</p>
                    </div>`;
            } else {
                _clearGrid();
                showGalleryPlaceholder(I18n.t('gallery.no_images'));
            }
            galleryGrid.className = 'gallery-grid';
            updateImageCount();
            return;
        }

        // 数据/筛选/排序变化的渲染入口：重置滚动帧守卫，
        // 确保显示集合变化后一定重建 DOM（滚动帧走 updateVirtualScroll，不经过这里）
        masonryRenderedRange = null;
        pinterestRenderedRange = null;
        listRenderedRange = null;
        if (currentLayout === 'masonry') {
            renderMasonry(displayImages);
        } else if (currentLayout === 'pinterest') {
            renderPinterest(displayImages);
        } else if (currentLayout === 'list') {
            renderList(displayImages);
        } else {
            renderGrid(displayImages);
        }

        updateImageCount();
    }

    function showGalleryPlaceholder(text) {
        const placeholder = document.getElementById('galleryPlaceholder');
        if (placeholder) {
            placeholder.textContent = text;
            placeholder.style.display = '';
        }
    }

    function hideGalleryPlaceholder() {
        const placeholder = document.getElementById('galleryPlaceholder');
        if (placeholder) {
            placeholder.style.display = 'none';
        }
    }

    function renderGrid(displayImages) {
        // ★ 修复 Bug 2：清除瀑布流留下的内联样式残留
        //   renderMasonry 写入 height/position，切换到网格时必须重置
        galleryGrid.style.height = '';
        galleryGrid.style.minHeight = '';
        galleryGrid.style.position = '';

        // ★ 修复 Bug 1：首次渲染时 containerHeight 可能为 0（用户从未滚动过），
        //   导致 rowsPerView 计算错误、spacer 高度错位、checkLoadMoreOnScroll 提前停止
        if (galleryScroll) containerHeight = galleryScroll.clientHeight;

        hideGalleryPlaceholder();
        galleryGrid.className = 'gallery-grid';
        updateGridColumns();

        const totalItems = displayImages.length;
        const columns = getColumnCount();
        const cardHeight = getThumbSize() + 36;
        const gap = 8;
        const rowHeight = cardHeight + gap;
        const overRows = overscanRows(rowHeight);
        const rowsPerView = Math.ceil(containerHeight / rowHeight) + overRows;
        const startRow = Math.max(0, Math.floor(scrollTop / rowHeight) - overRows);
        const startIndex = startRow * columns;
        // ★ 底部缓冲与顶部对称：顶部有缓冲行保护，底部也需要足够的行数，
        //   否则往上滚动时被删除的卡片距离视窗底边太近，用户会看到最后一行消失。
        const BOTTOM_PAD = Math.max(2, Math.floor(overRows / 4));
        const endIndex = Math.min(totalItems, startIndex + rowsPerView * columns + columns * BOTTOM_PAD);

        // ★ 滞回：仅在索引变化微小（≤1 行）且实际滚动距离也很小（<1.5 行高）时跳过，
        //   防止行边界振荡导致最后一排反复销毁重建。大步长滚动始终放行。
        //   renderedRange.start >= 0 确保 renderedRange 未被外部重置（如布局切换）
        if (_lastRenderScrollTop >= 0 && renderedRange.start >= 0) {
            const indexDelta = Math.abs(startIndex - renderedRange.start);
            const scrollDelta = Math.abs(scrollTop - _lastRenderScrollTop);
            if (indexDelta <= columns && scrollDelta < rowHeight * 1.5) {
                return;
            }
        }

        // ★ 相同窗口且 DOM 已存在 → 跳过渲染，避免跳动
        if (renderedRange.start === startIndex && renderedRange.end === endIndex && galleryGrid.children.length > 2) {
            return;
        }

        _lastRenderScrollTop = scrollTop;

        const prevStart = renderedRange.start;
        const prevEnd = renderedRange.end;
        renderedRange = { start: startIndex, end: endIndex };
        _lastWindowCardCount = endIndex - startIndex;

        // ★ 检测 DOM 结构是否来自其他渲染器（瀑布流 / progressiveRender），
        //   这类 DOM 没有 vs-spacer，增量更新逻辑不兼容，必须全量重建
        const hasGridSpacers = galleryGrid.querySelector('.vs-spacer-top');
        const domNeedsRebuild = galleryGrid.children.length > 0 && !hasGridSpacers;

        // ★ 首次渲染（或全量刷新）：直接构建
        const isFirstRender = domNeedsRebuild || prevStart < 0 || galleryGrid.children.length <= 2;
        if (isFirstRender) {
            const fragment = document.createDocumentFragment();

            const spacerTop = document.createElement('div');
            spacerTop.className = 'vs-spacer-top';
            spacerTop.style.cssText = `grid-column:1/-1;height:${startRow * rowHeight}px`;
            fragment.appendChild(spacerTop);

            for (let i = startIndex; i < endIndex && i < totalItems; i++) {
                fragment.appendChild(createImageCard(displayImages[i]));
            }

            const remainingRows = Math.ceil((totalItems - endIndex) / columns);
            const spacerBottom = document.createElement('div');
            spacerBottom.className = 'vs-spacer-bottom';
            spacerBottom.style.cssText = `grid-column:1/-1;height:${Math.max(0, remainingRows * rowHeight)}px`;
            fragment.appendChild(spacerBottom);

            _clearGrid();
            galleryGrid.appendChild(fragment);
            _prewarmThumbnails(displayImages, startIndex, endIndex);
            return;
        }

        // ★ 差异更新：只增删滑入/滑出视窗的卡片，不碰视窗内已有卡片
        //   这样图片不会因重建而跳动，也不会触发重新加载

        // 1. 更新 spacer-top 高度
        const spacerTop = galleryGrid.querySelector('.vs-spacer-top');
        if (spacerTop) {
            spacerTop.style.height = `${startRow * rowHeight}px`;
        }

        // 2. 更新 spacer-bottom 高度
        const remainingRows = Math.ceil((totalItems - endIndex) / columns);
        const spacerBottom = galleryGrid.querySelector('.vs-spacer-bottom');
        if (spacerBottom) {
            spacerBottom.style.height = `${Math.max(0, remainingRows * rowHeight)}px`;
        }

        // 3. 删除滑出视窗顶部的卡片（index < startIndex）
        //    卡片紧跟在 spacerTop 之后，按顺序删除头部
        if (prevStart < startIndex) {
            const toRemoveCount = Math.min(startIndex - prevStart, prevEnd - prevStart);
            for (let i = 0; i < toRemoveCount; i++) {
                // spacerTop 之后第一个卡片
                const afterSpacer = spacerTop ? spacerTop.nextSibling : galleryGrid.firstChild;
                if (afterSpacer && afterSpacer !== spacerBottom) {
                    _retireCard(afterSpacer); // 收进复用池：滚回来直接复用
                    galleryGrid.removeChild(afterSpacer);
                }
            }
        }

        // 4. 删除滑出视窗底部的卡片（index >= endIndex）
        //    卡片在 spacerBottom 之前，按顺序删除尾部
        if (prevEnd > endIndex) {
            const toRemoveCount = Math.min(prevEnd - endIndex, prevEnd - Math.max(prevStart, startIndex));
            for (let i = 0; i < toRemoveCount; i++) {
                const beforeSpacer = spacerBottom ? spacerBottom.previousSibling : galleryGrid.lastChild;
                if (beforeSpacer && beforeSpacer !== spacerTop) {
                    _retireCard(beforeSpacer); // 收进复用池：滚回来直接复用
                    galleryGrid.removeChild(beforeSpacer);
                }
            }
        }

        // 5. 在顶部前插入新滑入的卡片（新 startIndex < 旧 startIndex）
        if (startIndex < prevStart) {
            const insertBefore = spacerTop ? spacerTop.nextSibling : galleryGrid.firstChild;
            const fragment = document.createDocumentFragment();
            const insertEnd = Math.min(prevStart, endIndex);
            for (let i = startIndex; i < insertEnd && i < totalItems; i++) {
                fragment.appendChild(createImageCard(displayImages[i]));
            }
            galleryGrid.insertBefore(fragment, insertBefore);
        }

        // 6. 在底部追加新滑入的卡片（新 endIndex > 旧 endIndex）
        if (endIndex > prevEnd) {
            const fragment = document.createDocumentFragment();
            const appendStart = Math.max(prevEnd, startIndex);
            for (let i = appendStart; i < endIndex && i < totalItems; i++) {
                fragment.appendChild(createImageCard(displayImages[i]));
            }
            // 插入到 spacerBottom 之前
            if (spacerBottom) {
                galleryGrid.insertBefore(fragment, spacerBottom);
            } else {
                galleryGrid.appendChild(fragment);
            }
        }

        _prewarmThumbnails(displayImages, startIndex, endIndex);
    }

    function computeMasonryLayout(displayImages) {
        const gap = 8;
        const padding = 24; // galleryScroll padding (12px × 2)
        const containerW = Math.max(200, (galleryScroll ? galleryScroll.clientWidth : 800) - padding);
        const rowH = getThumbSize();
        masonryRowHeight = rowH;
        masonryContainerWidth = containerW;
        masonryFirstId = displayImages.length > 0 ? (displayImages[0].id || '') : '';
        masonryLayout = [];
        masonryTotalHeight = 0;

        if (displayImages.length === 0) {
            masonryLayoutVersion++;
            return;
        }

        let currentX = 0;
        let row = 0;

        for (let i = 0; i < displayImages.length; i++) {
            const img = displayImages[i];
            // ★ 默认宽高比：未知尺寸的图片用 4:3 替代正方形，更接近真实照片比例
            const w = img.width || (img.height ? Math.round(img.height * 4/3) : 0);
            const h = img.height || (img.width ? Math.round(img.width * 3/4) : 0);
            const ratio = (w && h && h > 0) ? w / h : 4/3;
            const displayW = Math.round(Math.min(rowH * ratio, containerW));

            if (currentX > 0 && currentX + displayW + gap > containerW) {
                row++;
                currentX = 0;
            }

            masonryLayout.push({
                imgIndex: i,
                row: row,
                x: currentX,
                y: row * (rowH + gap),
                w: displayW,
                h: rowH
            });

            currentX += displayW + gap;
        }

        // ★ 修复：最后一行不加 gap，总高度精确等于最后一行底边
        masonryTotalHeight = (row + 1) * rowH + row * gap;
        masonryLayoutVersion++;
    }

    function renderMasonry(displayImages) {
        hideGalleryPlaceholder();
        galleryGrid.className = 'gallery-grid masonry';
        // ★ 注意：_clearGrid（拆 DOM）被移到下方的滚动帧守卫之后——
        //   守卫命中时必须原样保留 DOM，已加载的图片才不会闪黑块

        const rowH = getThumbSize();
        const gap = 8;
        const rowStep = rowH + gap;

        // 布局缓存失效则重新计算
        const firstId = displayImages.length > 0 ? (displayImages[0].id || '') : '';
        if (masonryLayout.length !== displayImages.length ||
            masonryFirstId !== firstId ||
            masonryRowHeight !== rowH ||
            masonryContainerWidth !== (galleryScroll ? galleryScroll.clientWidth - 24 : 0) ||
            masonryLayoutVersion === 0) {
            computeMasonryLayout(displayImages);
        }

        if (displayImages.length === 0) {
            updateImageCount();
            return;
        }

        const totalRows = masonryLayout.length > 0
            ? masonryLayout[masonryLayout.length - 1].row + 1
            : 0;

        // ★ 修复：用 height 而非 minHeight 撑开滚动条
        //   minHeight 不能作为 position:absolute 子元素的定位基准
        galleryGrid.style.height = masonryTotalHeight + 'px';
        galleryGrid.style.minHeight = '';

        // ★ 修复：containerHeight 可能在首次渲染时为 0，fallback 到 clientHeight
        const viewH = containerHeight || galleryScroll.clientHeight;

        // 计算可见行范围（缓冲按像素预算换算行数，DOM 规模与缩略图尺寸无关）
        const masonryOverRows = overscanRows(rowStep);
        const firstVisibleRow = Math.max(0, Math.floor(scrollTop / rowStep) - masonryOverRows);
        const lastVisibleRow = Math.min(
            totalRows - 1,
            Math.ceil((scrollTop + viewH) / rowStep) + masonryOverRows
        );

        // 筛选可见图片（masonryLayout 按 row 单调递增，二分取切片，避免每帧 O(N) filter）
        let lo = 0, hi = masonryLayout.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (masonryLayout[mid].row < firstVisibleRow) lo = mid + 1; else hi = mid; }
        const sliceStart = lo;
        hi = masonryLayout.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (masonryLayout[mid].row <= lastVisibleRow) lo = mid + 1; else hi = mid; }
        const visibleItems = masonryLayout.slice(sliceStart, lo);
        _lastWindowCardCount = visibleItems.length;

        // ★ 滚动帧守卫 A：可见行范围、布局版本、数据首 id 均未变化 → DOM 原样保留。
        if (masonryRenderedRange &&
            masonryRenderedRange.first === firstVisibleRow &&
            masonryRenderedRange.last === lastVisibleRow &&
            masonryRenderedRange.version === masonryLayoutVersion &&
            masonryRenderedRange.firstId === firstId &&
            galleryGrid._absRendered === true) {
            updateImageCount();
            return;
        }

        // ★ 滚动帧守卫 B（增量）：布局与数据未变 → 只增删进出窗口的卡片，
        //   不拆窗口内已加载的卡片（防止图片闪黑、避免每帧 300+ 卡片的 DOM 重建掉帧）
        if (galleryGrid._absRendered === true &&
            masonryRenderedRange &&
            masonryRenderedRange.version === masonryLayoutVersion &&
            masonryRenderedRange.firstId === firstId) {
            const needed = new Map();
            for (const item of visibleItems) needed.set(item.imgIndex, item);
            _applyLayoutDiff(displayImages, needed);
            masonryRenderedRange = { first: firstVisibleRow, last: lastVisibleRow, version: masonryLayoutVersion, firstId };
            updateImageCount();
            return;
        }

        // 全量重建：首次渲染 / 布局重算 / 数据变化
        masonryRenderedRange = { first: firstVisibleRow, last: lastVisibleRow, version: masonryLayoutVersion, firstId };
        _clearGrid();

        const fragment = document.createDocumentFragment();

        // 创建可见卡片（spacer 已由父容器 height 撑开，不再需要绝对定位占位块）
        for (const item of visibleItems) {
            if (item.imgIndex < displayImages.length) {
                const card = createImageCard(displayImages[item.imgIndex], item);
                card.dataset.imgIndex = item.imgIndex;
                fragment.appendChild(card);
            }
        }

        galleryGrid.appendChild(fragment);
        galleryGrid._absRendered = true;
        updateImageCount();

        // 预温渲染范围外的缩略图
        const maxVisibleIndex = visibleItems.length > 0
            ? Math.max(...visibleItems.map(v => v.imgIndex))
            : 0;
        _prewarmThumbnails(displayImages, 0, maxVisibleIndex + 1);
    }

    // ============================================================
    //  竖版瀑布流（Pinterest 风格）
    //  固定列宽，不定高度，图片保留原始比例，不裁剪
    // ============================================================

    function computePinterestLayout(displayImages) {
        const gap = 8;
        const padding = 24; // galleryScroll padding (12px × 2)
        const containerW = Math.max(200, (galleryScroll ? galleryScroll.clientWidth : 800) - padding);
        // ★ 用 getThumbSize() 控制列宽（与 masonry 用 getThumbSize() 控制行高一致）
        //    列宽 = getThumbSize()，最少 2 列（确保竖版瀑布流效果）
        const colW = Math.max(80, Math.min(getThumbSize(), containerW - gap));
        const colCount = Math.max(2, Math.floor((containerW + gap) / (colW + gap)));

        pinterestColCount = colCount;
        pinterestColWidth = colW;
        pinterestContainerWidth = containerW;
        pinterestFirstId = displayImages.length > 0 ? (displayImages[0].id || '') : '';
        pinterestLayout = [];
        pinterestTotalHeight = 0;

        if (displayImages.length === 0) {
            pinterestLayoutVersion++;
            return;
        }

        // 每列的当前底部 Y 坐标
        const colHeights = new Array(colCount).fill(0);

        for (let i = 0; i < displayImages.length; i++) {
            const img = displayImages[i];
            const w = img.width || (img.height ? Math.round(img.height * 4/3) : 0);
            const h = img.height || (img.width ? Math.round(img.width * 3/4) : 0);
            const ratio = (w && h && h > 0) ? w / h : 4/3;

            // 选择当前最短的列
            let shortestCol = 0;
            let shortestHeight = colHeights[0];
            for (let c = 1; c < colCount; c++) {
                if (colHeights[c] < shortestHeight) {
                    shortestCol = c;
                    shortestHeight = colHeights[c];
                }
            }

            const displayH = Math.round(colW / ratio);
            const x = shortestCol * (colW + gap);
            const y = shortestHeight;

            pinterestLayout.push({
                imgIndex: i,
                col: shortestCol,
                x: x,
                y: y,
                w: colW,
                h: displayH
            });

            colHeights[shortestCol] = y + displayH + gap;
        }

        pinterestTotalHeight = Math.max(...colHeights) - gap;
        pinterestLayoutVersion++;

        // 构建 y 排序索引（滚动帧二分查询用）
        pinterestByY = pinterestLayout.slice().sort((a, b) => a.y - b.y);
        pinterestPrefixMaxIdx = new Array(pinterestByY.length);
        let maxIdx = -1;
        let maxH = 0;
        for (let i = 0; i < pinterestByY.length; i++) {
            if (pinterestByY[i].imgIndex > maxIdx) maxIdx = pinterestByY[i].imgIndex;
            pinterestPrefixMaxIdx[i] = maxIdx;
            if (pinterestByY[i].h > maxH) maxH = pinterestByY[i].h;
        }
        pinterestMaxItemH = maxH;
    }

    function renderPinterest(displayImages) {
        hideGalleryPlaceholder();
        galleryGrid.className = 'gallery-grid pinterest';
        // ★ 注意：_clearGrid（拆 DOM）已移到下方守卫之后——若每帧先清空 DOM，
        //   _absRendered 恒为 false，频带守卫永远失效，退化为每帧全量重建
        //   （这正是竖版瀑布流比 masonry/grid 卡的根因）。

        const gap = 8;

        // 布局缓存失效则重新计算
        const firstId = displayImages.length > 0 ? (displayImages[0].id || '') : '';
        if (pinterestLayout.length !== displayImages.length ||
            pinterestFirstId !== firstId ||
            pinterestColWidth === 0 ||
            pinterestContainerWidth !== (galleryScroll ? galleryScroll.clientWidth - 24 : 0) ||
            pinterestLayoutVersion === 0) {
            computePinterestLayout(displayImages);
        }

        if (displayImages.length === 0) {
            updateImageCount();
            return;
        }

        galleryGrid.style.height = pinterestTotalHeight + 'px';
        galleryGrid.style.minHeight = '';

        const viewH = containerHeight || galleryScroll.clientHeight;
        const colW = pinterestColWidth;
        // 估算可见行的行高范围，用平均高度做近似
        const avgItemH = pinterestLayout.length > 0
            ? pinterestTotalHeight / Math.max(1, pinterestLayout.length / pinterestColCount)
            : 200;
        const avgFullRowH = avgItemH + gap; // 一个"列满行"的平均高度

        // ★ 滚动帧守卫（频带量化）：可见范围按 PINTEREST_BAND 对齐。
        //   原 firstY/lastY 是浮点、每帧都变 → 守卫永不命中 → 每帧全量 diff
        //   （遍历全部 DOM 子节点 + 重建 Map）→ 惯性滑行时掉帧。
        //   窗口按 band 边界外扩 OVERSCAN，band 内任意滚动位置都被覆盖，
        //   同一 band 内可安全跳过（与 masonry 的行量化守卫等价）。
        const band = Math.floor(scrollTop / PINTEREST_BAND);
        const pinterestOverRows = overscanRows(avgFullRowH);
        const firstVisibleY = Math.max(0, band * PINTEREST_BAND - avgFullRowH * pinterestOverRows);
        const lastVisibleY = (band + 1) * PINTEREST_BAND + viewH + avgFullRowH * pinterestOverRows;

        // 筛选可见范围内的图片：★ 二分 y 排序索引取候选切片（原实现每帧
        // 对全量布局做 O(N) filter，图库上万张时是 pinterest 特有掉帧源）
        let lo = 0, hi = pinterestByY.length;
        const yLower = firstVisibleY - pinterestMaxItemH - gap;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (pinterestByY[mid].y < yLower) lo = mid + 1; else hi = mid; }
        const sliceStart = lo;
        hi = pinterestByY.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (pinterestByY[mid].y <= lastVisibleY) lo = mid + 1; else hi = mid; }
        const visibleItems = [];
        for (let i = sliceStart; i < lo; i++) {
            const item = pinterestByY[i];
            if ((item.y + item.h + gap) >= firstVisibleY && item.y <= lastVisibleY) {
                visibleItems.push(item);
            }
        }
        _lastWindowCardCount = visibleItems.length;

        // ★ 守卫 A：同一频带且布局/数据未变 → DOM 原样保留
        if (pinterestRenderedRange &&
            pinterestRenderedRange.band === band &&
            pinterestRenderedRange.version === pinterestLayoutVersion &&
            pinterestRenderedRange.firstId === firstId &&
            galleryGrid._absRendered === true) {
            updateImageCount();
            return;
        }

        // ★ 守卫 B（增量）：换 band 时只增删进出窗口的卡片
        if (galleryGrid._absRendered === true &&
            pinterestRenderedRange &&
            pinterestRenderedRange.version === pinterestLayoutVersion &&
            pinterestRenderedRange.firstId === firstId) {
            const needed = new Map();
            for (const item of visibleItems) needed.set(item.imgIndex, { layout: 'pinterest', item: item });
            _applyLayoutDiff(displayImages, needed);
            pinterestRenderedRange = { band: band, version: pinterestLayoutVersion, firstId: firstId };
            updateImageCount();
            return;
        }

        // 全量重建
        pinterestRenderedRange = { band: band, version: pinterestLayoutVersion, firstId: firstId };
        _clearGrid();

        const fragment = document.createDocumentFragment();
        for (const item of visibleItems) {
            if (item.imgIndex < displayImages.length) {
                const card = createImageCard(displayImages[item.imgIndex], { layout: 'pinterest', item: item });
                card.dataset.imgIndex = item.imgIndex;
                fragment.appendChild(card);
            }
        }

        galleryGrid.appendChild(fragment);
        galleryGrid._absRendered = true;
        updateImageCount();

        const maxVisibleIndex2 = visibleItems.length > 0
            ? Math.max(...visibleItems.map(v => v.imgIndex))
            : 0;
        _prewarmThumbnails(displayImages, 0, maxVisibleIndex2 + 1);
    }

    // ============================================================
    //  列表模式：大缩略图 + 详细信息（文件名、尺寸、大小、格式、时间、文件夹）
    // ============================================================

    function renderList(displayImages) {
        hideGalleryPlaceholder();
        galleryGrid.className = 'gallery-grid list';
        _clearGrid();

        const gap = 8;
        const padding = 24;
        const containerW = Math.max(300, (galleryScroll ? galleryScroll.clientWidth : 800) - padding);
        const colW = Math.floor((containerW - gap) / 2); // 两列，每列宽度
        const rowH = Math.max(60, getThumbSize()); // 行高 = 缩略图大小

        listRowHeight = rowH;
        listContainerWidth = containerW;
        const firstId = displayImages.length > 0 ? (displayImages[0].id || '') : '';
        const needsRecompute = listFirstId !== firstId ||
            listRowHeight !== rowH ||
            listContainerWidth !== containerW ||
            listLayoutVersion === 0;

        if (needsRecompute) {
            listFirstId = firstId;
            listRowHeight = rowH;
            listContainerWidth = containerW;
            const totalRows = Math.ceil(displayImages.length / 2);
            listTotalHeight = totalRows * (rowH + gap);
            listLayoutVersion++;
        }

        if (displayImages.length === 0) {
            updateImageCount();
            return;
        }

        galleryGrid.style.height = listTotalHeight + 'px';
        galleryGrid.style.minHeight = '';

        const viewH = containerHeight || galleryScroll.clientHeight;
        const rowStep = rowH + gap;
        const totalItems = displayImages.length;

        const listOverRows = overscanRows(rowStep);
        const firstVisibleRow = Math.max(0, Math.floor(scrollTop / rowStep) - listOverRows);
        const lastVisibleRow = Math.min(Math.ceil(totalItems / 2) - 1, Math.ceil((scrollTop + viewH) / rowStep) + listOverRows);
        const firstVisibleIdx = firstVisibleRow * 2;
        const lastVisibleIdx = Math.min(totalItems - 1, (lastVisibleRow + 1) * 2 - 1);
        _lastWindowCardCount = lastVisibleIdx - firstVisibleIdx + 1;

        // ★ 滚动帧守卫 A：可见范围与布局均未变化 → DOM 原样保留
        if (listRenderedRange &&
            listRenderedRange.firstIdx === firstVisibleIdx &&
            listRenderedRange.lastIdx === lastVisibleIdx &&
            listRenderedRange.version === listLayoutVersion &&
            listRenderedRange.firstId === firstId &&
            galleryGrid._absRendered === true) {
            updateImageCount();
            return;
        }

        // ★ 滚动帧守卫 B（增量）：只增删进出窗口的卡片
        if (galleryGrid._absRendered === true &&
            listRenderedRange &&
            listRenderedRange.version === listLayoutVersion &&
            listRenderedRange.firstId === firstId) {
            const needed = new Map();
            for (let i = firstVisibleIdx; i <= lastVisibleIdx; i++) {
                const row = Math.floor(i / 2);
                const col = i % 2;
                needed.set(i, { layout: 'list', x: col * (colW + gap), y: row * rowStep, w: colW, h: rowH });
            }
            _applyLayoutDiff(displayImages, needed);
            listRenderedRange = { firstIdx: firstVisibleIdx, lastIdx: lastVisibleIdx, version: listLayoutVersion, firstId };
            updateImageCount();
            return;
        }

        // 全量重建
        listRenderedRange = { firstIdx: firstVisibleIdx, lastIdx: lastVisibleIdx, version: listLayoutVersion, firstId };

        const fragment = document.createDocumentFragment();
        for (let i = firstVisibleIdx; i <= lastVisibleIdx; i++) {
            const row = Math.floor(i / 2);
            const col = i % 2;
            const x = col * (colW + gap);
            const y = row * rowStep;
            const layoutInfo = { layout: 'list', x: x, y: y, w: colW, h: rowH };
            const card = createImageCard(displayImages[i], layoutInfo);
            card.dataset.imgIndex = i;
            fragment.appendChild(card);
        }

        galleryGrid.appendChild(fragment);
        galleryGrid._absRendered = true;
        updateImageCount();
        _prewarmThumbnails(displayImages, 0, lastVisibleIdx + 1);
    }

    /**
     * 全量渲染网格（不使用虚拟滚动）
     * 用于搜索结果等需要一次性展示所有图片的场景
     * @param {Array} displayImages - 要渲染的图片数组
     */
    function renderGridFull(displayImages) {
        galleryGrid.className = 'gallery-grid';
        updateGridColumns();

        const totalItems = displayImages.length;
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < totalItems; i++) {
            fragment.appendChild(createImageCard(displayImages[i]));
        }
        _clearGrid();
        galleryGrid.appendChild(fragment);
        // 重置渲染范围，确保后续 renderGrid 能正确全量重建
        renderedRange = { start: -1, end: -1 };
        _lastRenderScrollTop = scrollTop;
        updateImageCount();
    }

    function updateVirtualScroll() {
        const displayImages = isFilteringActive ? filteredImages : images;
        if (displayImages.length === 0) return;
        if (currentLayout === 'grid') {
            renderGrid(displayImages);
        } else if (currentLayout === 'masonry') {
            renderMasonry(displayImages);
        } else if (currentLayout === 'pinterest') {
            renderPinterest(displayImages);
        } else if (currentLayout === 'list') {
            renderList(displayImages);
        }
    }

    function updateGridColumns() {
        galleryGrid.style.gridTemplateColumns = `repeat(auto-fill, minmax(${getThumbSize()}px, 1fr))`;
    }

    function getColumnCount() {
        const containerWidth = galleryScroll.clientWidth - 24;
        const gap = 8;
        return Math.max(1, Math.floor((containerWidth + gap) / (getThumbSize() + gap)));
    }

    // ==================== 图片卡片 ====================

    // 收藏状态缓存，避免每次渲染都查询 IndexedDB
    let favoriteCache = new Map();
    let favoriteCacheDirty = true;

    async function refreshFavoriteCache() {
        try {
            const favPaths = await Storage.getAllFavorites();
            favoriteCache = new Map(favPaths.map(p => [p, true]));
            favoriteCacheDirty = false;
        } catch (e) {
            // 缓存刷新失败，使用现有缓存
        }
    }

    function isFavCached(path) {
        return favoriteCache.has(path);
    }

    function formatFileSize(bytes) {
        if (!bytes || bytes <= 0) return '';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
        return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    }

    // ==================== 视窗优先的缩略图加载调度 ====================
    // 背景：虚拟滚动的 DOM 窗口很大（视窗上下各 50 行缓冲），卡片一插入就赋 src 的话，
    // 浏览器每个 origin 只有 6 个连接，队列会被视窗外的请求（尤其滚动路径上"路过"的图）排满，
    // 当前视窗里的图反而要排队等 —— 表现为"滚动时一路加载过来"。
    // 这里把"建卡片"和"发请求"解耦：
    //   卡片先只写 data-src 挂起 → 插入 DOM 后按视窗位置决定谁先发请求
    //   （视窗内立即发，视窗下方 1 屏交给 IntersectionObserver 预取），
    //   滚出视窗的在途请求会被中止，把连接让给当前视窗。
    const _pendingThumbImgs = new Set();
    let _thumbFlushTimer = null;

    // ★ 滚动进行中（含惯性）标志：暂停"视窗外预取"，只保证当前视窗内的图在加载。
    //   否则快速滚动会把路径前方的图（下方 1.5 屏 + observer 2 屏）全部提前拉起，
    //   这就是"滚动一路加载过来"的残留来源。滚动停止 150ms 后置回 false，
    //   由 _resumeImageObserver 用完整窗口把预取补回来（见 bindEvents 的 settle 分支）。
    let _thumbScrollBurst = false;

    function _queueThumbLoad(img, url) {
        img.dataset.src = url;
        _pendingThumbImgs.add(img);
        if (_thumbFlushTimer) return;
        // 0ms：等这一批卡片插入 DOM 之后再统一测量/发起（createImageCard 里还没有位置）
        _thumbFlushTimer = setTimeout(() => {
            _thumbFlushTimer = null;
            _flushThumbLoads();
        }, 0);
    }

    // 立即加载的窗口：视窗上方 0.5 屏 + 下方 2.5 屏（回滚/下滚都能提前就位）；
    // ★ 滚动中收紧到"视窗 + 沿滚动方向前方 1.5 屏"：底/顶边新进入视窗的图
    //   在滚动中就开始加载，不再等停止后补载——消除慢速滚动时持续从边缘
    //   进入的黑框。方向前方 1.5 屏量很小，不会挤占连接池（视窗内仍是
    //   high 优先级插队）。
    let _scrollDir = 1; // 滚动方向：1 向下，-1 向上（scroll 监听器更新）
    function _thumbLoadWindow() {
        if (!galleryScroll) return null;
        const rect = galleryScroll.getBoundingClientRect();
        if (_thumbScrollBurst) {
            // ★ 前方窗口必须覆盖虚拟滚动的 DOM 缓冲（OVERSCAN_PX=2000px，小缩略图时
            //   约 13 行）：窗口边缘新插入的行如果落在爆发窗口之外，要等滚动停稳
            //   150ms 后才补载——表现为小缩略图快滚时"出现 2-3 行空白、瞬间又补上"。
            //   取 max(1.5 屏, OVERSCAN_PX) 保证 DOM 里所有行都在派发窗口内。
            const ahead = Math.max((rect.height || window.innerHeight) * 1.5, OVERSCAN_PX);
            if (_scrollDir >= 0) {
                return { top: rect.top - rect.height * 0.5, bottom: rect.bottom + ahead, tight: true };
            }
            return { top: rect.top - ahead, bottom: rect.bottom + rect.height * 0.5, tight: true };
        }
        const vh = rect.height || window.innerHeight;
        return { top: rect.top - vh * 0.5, bottom: rect.bottom + vh * 2.5 };
    }

    function _flushThumbLoads() {
        if (_pendingThumbImgs.size === 0) return;
        const imgs = Array.from(_pendingThumbImgs);
        _pendingThumbImgs.clear();
        for (const img of imgs) _dispatchThumb(img);
    }

    // 按距离分派一张待加载的缩略图：
    //   视窗内（上 0.5 屏 / 下 1.5 屏）→ 立即发请求；
    //   近处（8 屏内）→ 交给 IntersectionObserver（rootMargin 8 屏）预取；
    //   更远 / 已被虚拟滚动移除 → 挂起（滚近时由滚动调度捡起），不占用连接也不被 observer 持有。
    // ★ 缩略图加载并发上限（压测结论：进入未缓存区时，前后 50 行的预取洪流
    //   会同时灌满浏览器 6 连接与后端生成队列——视窗内的图被淹没，表现为整页
    //   黑框、停稳后还要等队列排空才出图，手动滚动触发中止/重排才救活）。
    //   同一时刻真正在途的请求封顶 THUMB_MAX_INFLIGHT，其余保持 data-src 挂起；
    //   每释放一个名额立即按当前窗口重新调度（视窗内永远最优先）。
    const THUMB_MAX_INFLIGHT = 64;
    // ★ 预算 = max(64, 一屏可见数 + 16)：管道保持满载。
    //   ★ 教训：不要按"冷区"收缩预算——冷区生成是后端吞吐瓶颈（4-12 并发），
    //     前端收缩管道只会把所有请求串行化，反而更慢（实测）。视窗优先靠
    //     "两遍派发 + 身后优先抢占"保证，不靠缩管道。
    function thumbMaxInflight() {
        if (!galleryScroll) return THUMB_MAX_INFLIGHT;
        const cols = getColumnCount();
        const rows = Math.ceil(galleryScroll.clientHeight / (getThumbSize() + 44)) + 2;
        return Math.max(THUMB_MAX_INFLIGHT, cols * rows + 16);
    }
    const _inflightThumbs = new Set();
    let _thumbPumpTimer = null;
    function _thumbInflightRelease(img) {
        if (_inflightThumbs.delete(img)) _scheduleThumbPump();
    }
    // ★ 预算抢占：视窗要加载但名额满时，中止低价值的在途请求腾位。
    //   ★ 关键教训：不能简单踢"离视窗最远"——快滚时那往往是前方即将到达的图，
    //     冷区生成需要数秒，反复抢占会让任何一张都活不到完成（后端
    //     clientGone 放弃生成）→ 全屏黑框。正确的牺牲顺序：
    //     1) 滚动方向"身后"的（用户已看过/不会再看，浪费最小）；
    //     2) 同类中最年轻的（刚发出、后端多半还没开始生成，损失小）；
    //     3) 身后的都没有时，才牺牲 2 屏外的前方预取。
    function _thumbEvictStale() {
        if (!galleryScroll) return _inflightThumbs.size < thumbMaxInflight();
        const rect = galleryScroll.getBoundingClientRect();
        const vh = rect.height || window.innerHeight;
        let victim = null, best = Infinity;
        for (const img of _inflightThumbs) {
            if (!img.isConnected) { _inflightThumbs.delete(img); continue; } // 已脱离 DOM:直接回收
            const r = img.getBoundingClientRect();
            // 视窗 ±0.5 屏内不动（正在看的和刚看过一眼的）
            if (r.bottom >= rect.top - vh * 0.5 && r.top <= rect.bottom + vh * 0.5) continue;
            const behind = _scrollDir >= 0 ? r.bottom < rect.top : r.top > rect.bottom;
            const age = performance.now() - (img._thumbSentAt || 0);
            const cost = (behind ? 0 : 1e9) + age;
            if (cost < best) { best = cost; victim = img; }
        }
        if (!victim) return _inflightThumbs.size < thumbMaxInflight();
        // 身后没有可牺牲的时，只允许牺牲 2 屏外的前方预取（近处前方是马上要看的）
        if (best >= 1e9) {
            const r = victim.getBoundingClientRect();
            const dist = Math.max(rect.top - r.bottom, r.top - rect.bottom, 0);
            if (dist < vh * 2) return _inflightThumbs.size < thumbMaxInflight();
        }
        // ★ 强制保证名额真正归还：_deferThumbLoad 对"已完成但 load 事件未处理"
        //   的图会提前 return（不释放）——若不兜底，名额只增不减（实测
        //   inflight=87/48），上限形同虚设，连接池再次被洪流灌死 → 全屏黑框
        const before = _inflightThumbs.size;
        _deferThumbLoad(victim);
        if (_inflightThumbs.size >= before) _inflightThumbs.delete(victim);
        return true;
    }
    function _scheduleThumbPump() {
        if (_thumbPumpTimer || _inflightThumbs.size >= thumbMaxInflight()) return;
        _thumbPumpTimer = setTimeout(() => {
            _thumbPumpTimer = null;
            if (_inflightThumbs.size < thumbMaxInflight()) _resumeImageObserver();
        }, 0);
    }

    // ★ 调度状态监视 + 看门狗：每 3 秒记录在途/挂起/失败数量（进 trace + console）。
    //   看门狗：视窗内有挂起图片、名额有空位、但 4 秒内没有任何一次派发成功
    //   （调度链某环节死亡：泵定时器丢失/观察器不再回调/事件未触发）→
    //   强制跑一遍 _resumeImageObserver 并在 trace 里记录。完全空闲时静默。
    let _lastThumbDispatchAt = performance.now();
    setInterval(() => {
        if (!galleryGrid) return;
        // ★ 账本自检：名额超限说明有泄漏（卡片被重建/释放事件丢失），强制回收，
        //   绝不让上限失效——上限失效 = 洪流回归 = 全屏黑框。
        //   两步回收：先删确定已死的（已完成/已断开），仍超限则按入账顺序
        //   硬裁到预算内（Set 保持插入序，最老的先出账）。删账只影响计数，
        //   请求本身照常完成，load 事件里的释放是幂等的。
        if (_inflightThumbs.size > thumbMaxInflight()) {
            for (const img of [..._inflightThumbs]) {
                if (img.complete || !img.isConnected) _inflightThumbs.delete(img);
            }
            while (_inflightThumbs.size > thumbMaxInflight()) {
                const oldest = _inflightThumbs.values().next().value;
                _inflightThumbs.delete(oldest);
            }
            trace('[thumbq] 账本超限已强制回收, inflight=' + _inflightThumbs.size);
        }
        const pending = galleryGrid.querySelectorAll('img[data-src]').length;
        const errs = galleryGrid.querySelectorAll('.img-error').length;
        const budget = thumbMaxInflight();
        if (pending === 0 && errs === 0 && _inflightThumbs.size === 0) {
            _lastThumbDispatchAt = performance.now();
            return;
        }
        // ★ 看门狗：有空位、有挂起、4s 无派发 → 强制补一次调度
        const idleFor = performance.now() - _lastThumbDispatchAt;
        if (_inflightThumbs.size < budget && pending > 0 && idleFor > 4000) {
            trace('[thumbq] 看门狗触发: inflight=' + _inflightThumbs.size + '/' + budget +
                ' pending=' + pending + ' 距上次派发=' + idleFor.toFixed(0) + 'ms → 强制重调度');
            _lastThumbDispatchAt = performance.now();
            _resumeImageObserver();
            return;
        }
        trace('[thumbq] inflight=' + _inflightThumbs.size + '/' + budget +
            ' pending=' + pending + ' err=' + errs +
            ' burst=' + _thumbScrollBurst + ' dir=' + _scrollDir);
    }, 3000);

    function _dispatchThumb(img, win) {
        // ★ 用属性级判断而非 img.src：src='' 的 IDL 属性会解析成页面地址（truthy）
        if (!img || !img.dataset.src || img.getAttribute('src')) return;
        if (!img.isConnected) {
            if (intersectionObserver) intersectionObserver.unobserve(img);
            return;
        }
        if (win === undefined) win = _thumbLoadWindow();
        if (!win) { _startThumbLoad(img); return; }
        const r = img.getBoundingClientRect();
        if (r.bottom >= win.top && r.top <= win.bottom) {
            _startThumbLoad(img);
            return;
        }
        // ★ 预取窗口 = 视窗前后各 50 行（用户定版）：窗口内的图交给 Observer
        //   预取（low 优先级），更远的挂起。unobserve 是必要的——滚近后
        //   _resumeImageObserver 会重新 observe，而 IntersectionObserver 对
        //   "新观察且已相交"的元素会立即回调一次，所以不会被漏掉。
        if (win.tight) {
            if (intersectionObserver) intersectionObserver.unobserve(img);
            return;
        }
        const prefetch = prefetchPx();
        const near = r.top <= win.bottom + prefetch && r.bottom >= win.top - prefetch;
        if (near) {
            _observeThumb(img);
        } else if (intersectionObserver) {
            intersectionObserver.unobserve(img);
        }
    }

    // 立即发起加载（视窗内/预取区内）
    function _startThumbLoad(img) {
        if (!img || !img.dataset.src || img.getAttribute('src')) return;
        // ★ 并发预算：满载时循环抢占（每次必须真正腾出一个名额）；
        //   抢不到（名额都被视窗附近占用）才保持挂起，腾位后由 _scheduleThumbPump
        //   重新调度——挂起的图仍带 data-src，不会被漏掉
        let guard = 0;
        while (_inflightThumbs.size >= thumbMaxInflight() && guard++ < 96) {
            if (!_thumbEvictStale()) return;
        }
        img._deferred = false;
        _lastThumbDispatchAt = performance.now();
        if (intersectionObserver) intersectionObserver.unobserve(img);
        // ★ 视窗内请求插队：fetchpriority=high 让浏览器把这条请求排到连接池最前，
        //   预取图（low）不会挤占当前视窗的加载
        img.setAttribute('fetchpriority', 'high');
        _inflightThumbs.add(img);
        img._thumbSentAt = performance.now(); // 抢占时判断"浪费了多少工作"用
        img.addEventListener('load', () => _thumbInflightRelease(img), { once: true });
        img.addEventListener('error', () => _thumbInflightRelease(img), { once: true });
        img.src = img.dataset.src;
        img.removeAttribute('data-src');
        armThumbTimeout(img);
    }

    // 交给 IntersectionObserver 预取（rootMargin = 1 屏）
    function _observeThumb(img) {
        if (!img || !img.dataset.src || img.getAttribute('src')) return;
        // ★ 预取请求降权：不与视窗内图片抢连接
        img.setAttribute('fetchpriority', 'low');
        if (intersectionObserver) intersectionObserver.observe(img);
        else _startThumbLoad(img);
    }

    // 中止在途请求并退回"待调度"状态（滚出视窗时调用，把连接槽让给视窗内的图）
    function _deferThumbLoad(img) {
        if (!img) return;
        const attrSrc = img.getAttribute('src');
        if (!attrSrc || (img.complete && img.naturalWidth > 0)) return;
        _thumbInflightRelease(img); // 人为中止：立即归还并发名额
        img._deferred = true; // 让 error 处理器忽略这次"人为中止"，不计入重试
        if (!img.dataset.src) img.dataset.src = attrSrc;
        clearTimeout(img._thumbTimeout);
        // ★ 必须用 removeAttribute('src')，不能 img.src = ''：空串 src 的
        //   IDL 属性会解析成"当前页面地址"（truthy）——所有 `if (img.src)`
        //   的"已加载"判断从此对这张图永远为真，调度器再也不派发它
        //   （实测：看门狗强制重调度后依然一张都发不出去 → 整屏黑框）。
        img.removeAttribute('src');
        img.classList.add('loading');
        if (intersectionObserver) intersectionObserver.observe(img);
    }

    // ★ 缩略图加载超时兜底：请求可能长时间挂起（后端排队/阻塞、切换文件夹后 worker
    //   重启等），既不触发 load 也不触发 error → 卡片永远停在 opacity:0。
    //   超时后主动派发 error，交给卡片上的重试逻辑。
    function armThumbTimeout(img) {
        clearTimeout(img._thumbTimeout);
        img._thumbTimeout = setTimeout(() => {
            if (img.complete && img.naturalWidth > 0) return; // 实际已加载，无需重试
            img.dispatchEvent(new Event('error'));
        }, 25000);
    }

    // ★ 自愈：缩略图最终生成成功后，把已经显示 "Load failed" 的卡片重新拉一次。
    //   此前失败即永久黑块——后端其实已经生成好了，用户只能刷新/滚动才能看到。
    //   由 thumb:progress 事件触发（后端每生成一张就节流通知，此时字节已落库）。
    let _failedThumbHealAt = 0;
    function retryFailedThumbs() {
        if (!galleryGrid) return 0;
        const now = Date.now();
        // thumb:progress 每 300ms 一次，全量遍历失败卡片有成本 → 限制自愈频率
        if (now - _failedThumbHealAt < 2000) return 0;
        _failedThumbHealAt = now;
        let healed = 0;
        galleryGrid.querySelectorAll('.image-card .img-error').forEach((errDiv) => {
            const img = errDiv.parentNode && errDiv.parentNode.querySelector('img');
            if (!img) return;
            const healCount = parseInt(img.dataset.healCount) || 0;
            if (healCount >= 3) return; // 兜底：同一张图最多自愈 3 次（真损坏的图不再反复请求）
            img.dataset.healCount = healCount + 1;
            img.dataset.retryCount = '0'; // 重置普通重试计数，让它重新走完整重试流程
            const baseUrl = (img.src || '').replace(/[&?]_r=[^&]*/g, '');
            if (!baseUrl) return;
            errDiv.remove();
            img.style.display = img.dataset.prevDisplay || '';
            img.removeAttribute('src');
            img.src = baseUrl + (baseUrl.includes('?') ? '&' : '?') + '_r=' + Math.random().toString(36).slice(2);
            armThumbTimeout(img);
            healed++;
        });
        if (healed > 0) trace('[thumb] 自愈重试已失败缩略图:', healed);
        return healed;
    }

    // ============ 卡片复用池（滚动回去不再重新加载）============
    // 虚拟滚动会把滑出渲染窗口的卡片从 DOM 移除。如果直接丢弃，滚回来时
    // createImageCard 会新建一个 <img>：重新发请求 + 淡入，用户看到"图片消失又重载"。
    // 这里把被移除的卡片按"布局几何 + 路径"收进池子，滚回原位置时复用同一个 DOM 节点
    // （连带浏览器已解码的位图），瞬间恢复。池子有上限，超出按插入顺序淘汰最旧的。
    const _cardPool = new Map();

    // 池子上限按缩略图尺寸自适应：单张卡片持有的已解码位图约 size²×4 字节，
    // 大缩略图下必须收紧张数，否则几百张就能吃掉几百 MB 内存（目标约 60MB 以内）。
    let _lastWindowCardCount = 0;    // 最近一次渲染的可见窗口卡片数（渲染器更新），
                                     // ★ 缩略图调小时 列数×行数 会爆炸（如 120px 行高 × 14 列
                                     //   × 50 行 ≈ 700 张），复用池必须罩住窗口，
                                     //   否则每帧滚动都在淘汰已加载的卡片 → 图片闪黑框
    function _cardPoolMax() {
        const base = getThumbSize() >= 360 ? 180 : getThumbSize() >= 280 ? 240 : 400;
        return Math.max(base, _lastWindowCardCount + 80);
    }

    // 卡片的内联样式由布局几何决定，几何变了就不能复用（必须重建）。
    function _cardPoolKey(imgData, masonryLayout) {
        let geo;
        if (masonryLayout && masonryLayout.layout === 'list') {
            geo = 'list:' + masonryLayout.x + ',' + masonryLayout.y + ',' + masonryLayout.w + ',' + masonryLayout.h;
        } else if (masonryLayout && masonryLayout.layout === 'pinterest') {
            const it = masonryLayout.item || {};
            geo = 'pin:' + it.x + ',' + it.y + ',' + it.w + ',' + it.h;
        } else if (masonryLayout) {
            geo = 'mas:' + masonryLayout.x + ',' + masonryLayout.y + ',' + masonryLayout.w + ',' + masonryLayout.h;
        } else {
            // 网格：几何只取决于缩略图尺寸
            geo = 'grid:' + currentLayout + ':' + getThumbSize();
        }
        return geo + '\u0000' + imgData.path;
    }

    function _cardPoolPut(card) {
        if (!card || !card._poolKey) return;
        // 已在池中的先删再插，保证 Map 迭代顺序 = 最近使用顺序
        _cardPool.delete(card._poolKey);
        _cardPool.set(card._poolKey, card);
        while (_cardPool.size > _cardPoolMax()) {
            const oldestKey = _cardPool.keys().next().value;
            // ★ 淘汰即彻底拆掉：否则挂在 document.body 的标签菜单会永久留在页面里，
            //   并反向引用把整张卡片（含 <img>）钉住，池子的内存上限就形同虚设。
            _teardownCardDetails(_cardPool.get(oldestKey));
            _cardPool.delete(oldestKey);
        }
    }

    // 彻底拆掉一张卡片上的附属物：body 上的标签下拉菜单、悬停按钮、覆盖层，
    // 以及尚未执行的详情构建任务。拆完复位 _detailsBuilt，卡片若再被复用会重建。
    function _teardownCardDetails(card) {
        if (!card) return;
        if (card._detailsHandle !== undefined && card._detailsCancel) {
            try { card._detailsCancel(card._detailsHandle); } catch (e) { /* 已执行完的 handle 取消无害 */ }
        }
        card._detailsHandle = undefined;
        if (card._tagDropdown) {
            card._tagDropdown._triggerBtn = null; // 断开反向引用，卡片才可能被回收
            card._tagDropdown.remove();
            card._tagDropdown = null;
        }
        if (card._overlay) { card._overlay.remove(); card._overlay = null; }
        if (card._hoverActions) { card._hoverActions.remove(); card._hoverActions = null; }
        card._detailsBuilt = false;
    }

    function _cardPoolTake(poolKey, imgData) {
        const card = _cardPool.get(poolKey);
        if (!card) return null;
        _cardPool.delete(poolKey);
        if (card.dataset.path !== imgData.path) return null;
        // 缩略图 URL 变了（清过缓存/重新生成）→ 旧位图已作废，重建
        if (card._thumbUrl !== imgData.thumbnailUrl) return null;
        return card;
    }

    // 把一张卡片摘下来收进池子：先取消它的超时与观察，避免游离节点继续占资源
    function _retireCard(card) {
        if (!card || !card._poolKey) return;
        const img = card._thumbImg;
        if (img) {
            // ★ 释放并发名额（退休卡片的请求不再受调度管辖），但保留超时兜底：
            //   清掉 _thumbTimeout 会让在途请求永远不完成也不报错 → 名额被占死
            //   （实测 inflight=51/16 挂 60 秒不动）。让 25s 超时自然触发，
            //   触发时 release 是幂等的，重复释放无副作用。
            _thumbInflightRelease(img);
            if (intersectionObserver) intersectionObserver.unobserve(img);
        }
        // 卡片要离开视野了：收起可能开着的标签菜单，避免留下一个没有锚点的浮层
        if (card._tagDropdown) card._tagDropdown.classList.remove('show');
        _cardPoolPut(card);
    }

    // 把画廊里现有的卡片收进复用池（清 DOM 前调用）
    function _harvestGridCards() {
        if (!galleryGrid) return;
        const kids = galleryGrid.children;
        // 倒序收割：视口顶部的卡片最后入池 → 最先被重新取用时不会因超限被淘汰
        for (let i = kids.length - 1; i >= 0; i--) {
            const el = kids[i];
            if (el.classList && el.classList.contains('image-card')) _retireCard(el);
        }
    }

    // 清空画廊：先把已建好的卡片收进复用池，再清 DOM
    function _clearGrid(html) {
        if (!galleryGrid) return;
        _harvestGridCards();
        // DOM 被任何渲染器重建后，masonry 的"范围未变即跳过"守卫必须失效一次，
        // 否则从 grid/list 切回 masonry 时会误判"DOM 还在"而跳过渲染
        galleryGrid._absRendered = false;
        galleryGrid.innerHTML = html || '';
    }

    // ★ 绝对定位布局（masonry/pinterest/list）的增量差异更新。
    //   卡片位置由布局数据决定、无 DOM 顺序依赖，滚动帧只需要：
    //   把滑出窗口的卡片 retire 回池，把新滑入的卡片从池里取/新建并 append。
    //   工作量 O(进出窗口的卡片数)，代替原先 O(整个窗口) 的全量拆建——
    //   后者正是惯性滚动 landing 在未缓存区域后掉帧的主因（每帧拆建 300+ 卡片，
    //   复用池跟不上就把已加载的图拆成空 <img>，表现为"滑动变慢、图片变黑"）。
    //   needed: Map(imgIndex -> createImageCard 的第二个参数 geometry)
    function _applyLayoutDiff(displayImages, needed) {
        const children = Array.from(galleryGrid.children);
        for (const card of children) {
            const idx = parseInt(card.dataset.imgIndex);
            if (needed.has(idx)) {
                needed.delete(idx); // 保留：已在 DOM 里
            } else {
                _retireCard(card);
                card.remove();
            }
        }
        if (needed.size > 0) {
            const frag = document.createDocumentFragment();
            for (const [idx, geo] of needed) {
                if (idx >= displayImages.length) continue;
                const card = createImageCard(displayImages[idx], geo);
                card.dataset.imgIndex = idx;
                frag.appendChild(card);
            }
            galleryGrid.appendChild(frag);
        }
        galleryGrid._absRendered = true;
    }

    // 复用卡片时刷新"回收期间可能变了"的状态
    function _refreshCard(card, imgData) {
        card.classList.toggle('selected', selectedImages.has(imgData.path));
        card.classList.toggle('active', imgData.path === activeImagePath);
        card.classList.toggle('favorite', isFavCached(imgData.path));
        card._imgData = imgData;
        const img = card._thumbImg;
        if (img) {
            img.alt = imgData.name;
            // 清掉上次"Load failed"留下的痕迹：隐藏的 img + 错误提示，否则复用后
            // 图片即使加载成功也看不见
            if (img.style.display === 'none') img.style.display = img.dataset.prevDisplay || '';
            delete img.dataset.prevDisplay;
            if (card._thumbWrapper) {
                const errDiv = card._thumbWrapper.querySelector('.img-error');
                if (errDiv) errDiv.remove();
            }
            const attrSrc = img.getAttribute('src'); // 属性级：img.src 会被 src='' 污染成页面地址
            const broken = img.complete && img.naturalWidth === 0 && !!attrSrc;
            if (broken || (!attrSrc && !img.dataset.src)) {
                // 位图已失效（blob 被 revoke / 缓存被清）→ 重新走一遍调度
                _thumbInflightRelease(img);
                img.removeAttribute('src');
                img.dataset.retryCount = '0';
                img.classList.add('loading');
                if (imgData.thumbnailUrl) _queueThumbLoad(img, imgData.thumbnailUrl);
            } else if (img.src && img.complete && img.naturalWidth > 0) {
                img.classList.remove('loading');
                img.style.opacity = '1';
            } else if (attrSrc) {
                // 仍在传输中：补回超时兜底
                armThumbTimeout(img);
            }
        }
        if (card._infoFilename) {
            card._infoFilename.textContent = imgData.name;
            card._infoFilename.title = imgData.name;
        }
        // 详情（overlay/收藏/标签按钮）还没构建过 → 用当前 imgData 补建
        if (!card._detailsBuilt && card._thumbWrapper) {
            _scheduleCardDetails(card, card._thumbWrapper, imgData);
        }
        return card;
    }

    // ★ 瀑布流宽高比自校正（存量 0 尺寸/占位数据的兜底）：
    //   缩略图本来就要加载，onload 时浏览器免费给出 naturalWidth/Height——
    //   与库中记录缺失或偏差 >5% 时更新数据对象并去抖重排（只影响本次会话，
    //   后台 backfillImageDimensions 用头部快解析写库后新会话直接命中真实尺寸）。
    let _aspectFixTimer = null;
    let _lastAspectRenderAt = -Infinity;
    const ASPECT_RELAYOUT_MIN_INTERVAL = 1200; // 两次重排的最小间隔
    function scheduleAspectRelayout() {
        if (_aspectFixTimer) return; // 已排程：本次校正随下一次 render 一并生效
        // ★ 最小间隔 1.2s：并发预算化后缩略图细水长流地到货，每张到货都可能
        //   触发校正——不加间隔就是每 400ms 一次全量重排（"页面不停地刷新"）。
        //   多张图的校正在间隔内自动攒批，一次 render 全部生效。
        const wait = Math.max(400, ASPECT_RELAYOUT_MIN_INTERVAL - (performance.now() - _lastAspectRenderAt));
        _aspectFixTimer = setTimeout(() => {
            _aspectFixTimer = null;
            _lastAspectRenderAt = performance.now();
            // 滚动中就执行重排：滚动锚定已由 .gallery-scroll 的
            // overflow-anchor:none 禁用，重排不会再推偏滚动条；
            // 若推迟到停稳，滚动途中窗口会残留空白（实测）。
            try { render(); } catch (e) { /* 静默 */ }
        }, wait);
    }
    function noteRealAspect(imgData, img) {
        if (!imgData || !img || !img.naturalWidth || !img.naturalHeight) return;
        const nw = img.naturalWidth, nh = img.naturalHeight;
        const w = imgData.width || 0, h = imgData.height || 0;
        if (!w || !h) {
            imgData.width = nw;
            imgData.height = nh;
            scheduleAspectRelayout();
            return;
        }
        const realRatio = nw / nh;
        if (Math.abs(w / h - realRatio) / realRatio > 0.05) {
            imgData.width = nw;
            imgData.height = nh;
            scheduleAspectRelayout();
        }
    }

    function createImageCard(imgData, masonryLayout) {
        const poolKey = _cardPoolKey(imgData, masonryLayout);
        const reused = _cardPoolTake(poolKey, imgData);
        if (reused) return _refreshCard(reused, imgData);

        const card = document.createElement('div');
        card.className = 'image-card';
        card.dataset.path = imgData.path;
        card._poolKey = poolKey;
        card._thumbUrl = imgData.thumbnailUrl;
        card._imgData = imgData;

        // ★ 拖拽到左侧文件夹树进行批量移动（拖拽）/ 复制（Ctrl+拖拽）。
        //   拖动的图片在选区内时携带整个选区，否则只携带该卡片。
        card.draggable = true;
        card.addEventListener('dragstart', (e) => {
            let paths;
            if (selectedImages.has(imgData.path)) {
                paths = getSelectedImages().map(i => i.path);
            } else {
                paths = [imgData.path];
            }
            e.dataTransfer.setData('application/x-lg-image-paths', JSON.stringify(paths));
            e.dataTransfer.effectAllowed = 'copyMove';
        });

        if (selectedImages.has(imgData.path)) {
            card.classList.add('selected');
        }
        if (imgData.path === activeImagePath) {
            card.classList.add('active');
        }

        // ★ 收藏边框立即显示，不延迟
        if (isFavCached(imgData.path)) {
            card.classList.add('favorite');
        }

        const wrapper = document.createElement('div');
        wrapper.className = 'card-img-wrapper';

        const img = document.createElement('img');
        // ★ 不能用原生 loading='lazy'：缩略图调度器已自管加载窗口（视窗+预取行）。
        //   原生 lazy 只加载 Chrome 视窗阈值内的图，预取区设了 src 也不取 → 无 load 事件
        //   → inflight 名额永久占用 → 预算假满、调度停摆（表现为导入初期黑框、
        //   请求根本不到后端、硬盘无活动，随滚动才涓流恢复）。取回调度权。
        card._thumbWrapper = wrapper;
        card._thumbImg = img;

        if (imgData.thumbnailUrl) {
            img.className = 'loading';
            img.alt = imgData.name;
            img.decoding = 'async';

            // ★ 加载超时兜底见 armThumbTimeout（模块级）：超时后强制走重试，
            //   重试耗尽显示失败占位；后端随后生成成功时由 retryFailedThumbs 自愈。
            img.addEventListener('error', function retryLoad() {
                clearTimeout(img._thumbTimeout);
                // ★ 人为中止（滚出视窗被 _deferThumbLoad 清空 src）不算加载失败：
                //   直接返回，不消耗重试次数；滚回来时由调度器重新发起。
                if (this._deferred) return;
                // ★ 快速滚动中滚出视窗的错误不进入重试（重试风暴会烧光 5 次配额，
                //   搜索结果缩略图多为按需生成，排队久时尤其严重）：
                //   退回"待调度"状态，滚动停止后由 _resumeImageObserver / 滚回来
                //   进入视窗时重新发起，不消耗 retryCount。
                const _gr = galleryScroll ? galleryScroll.getBoundingClientRect() : null;
                const _rr = this.getBoundingClientRect();
                if (_gr && (_rr.bottom < _gr.top || _rr.top > _gr.bottom)) {
                    _deferThumbLoad(this);
                    this.dataset.retryCount = '0';
                    return;
                }
                let retries = parseInt(this.dataset.retryCount) || 0;
                // ★ 5 次重试 + 退避上限 3s：快速滚动时失败多因请求排队超时（后端生成
                //   队列拥挤），并非真失败；更多次更温和的重试能把绝大多数卡救回来。
                if (retries < 5) {
                    retries++;
                    this.dataset.retryCount = retries;
                    const delay = Math.min(500 * retries, 3000) + Math.random() * 500;
                    const baseUrl = imgData.thumbnailUrl || this.dataset.src || this.src;
                    if (baseUrl) {
                    setTimeout(() => {
                        this.removeAttribute('src');
                        this.setAttribute('fetchpriority', 'high');
                        this.src = baseUrl.replace(/[&?]_r=[^&]*/g, '') + (baseUrl.includes('?') ? '&' : '?') + '_r=' + Math.random().toString(36).slice(2);
                        armThumbTimeout(this);
                    }, delay);
                    }
                } else {
                    // 记录原始 display，供自愈时恢复（grid 模式下 img 是 display:block）
                    if (this.dataset.prevDisplay === undefined) this.dataset.prevDisplay = this.style.display || '';
                    this.style.display = 'none';
                    const errorDiv = document.createElement('div');
                    errorDiv.className = 'img-error';
                    errorDiv.textContent = 'Load failed';
                    if (this.parentNode) this.parentNode.insertBefore(errorDiv, this);
                }
            });
            img.addEventListener('load', () => clearTimeout(img._thumbTimeout));
            // ★ 视窗优先：这里只挂起（写 data-src），等卡片插入 DOM 后由 _flushThumbLoads
            //   按视窗位置决定加载顺序——视窗内的先发请求，视窗外的滚近了再发。
            //   （以前是直接赋 src，DOM 窗口里上下各 25 行的卡片会同时抢连接。）
            _queueThumbLoad(img, imgData.thumbnailUrl);
            trace('[thumb] 图廊请求缩略图 id=', imgData.id, 'url=', imgData.thumbnailUrl, 'folder=', imgData.folder);
        } else {
            img.className = 'loading placeholder-loading';
            img.alt = imgData.name;
            img.style.opacity = '0.3';
        }

        if (currentLayout === 'grid') {
            // ★ wrapper 固定宽高，不随图片原始尺寸变化
            wrapper.style.width = '100%';
            wrapper.style.height = getThumbSize() + 'px';
            wrapper.style.overflow = 'hidden';
            wrapper.style.background = '#000';
            wrapper.style.flexShrink = '0';
            // ★ img 充满 wrapper，object-fit:contain 保持比例不裁剪
            img.style.width = '100%';
            img.style.height = '100%';
            img.style.objectFit = 'contain';
            img.style.display = 'block';
            img.style.flexShrink = '0';
            // ★ 淡入（修复竞态：图片若已从缓存瞬间加载，load 事件不会再触发）
            img.style.opacity = '0';
            img.style.transition = 'opacity 0.2s ease';
            const handleLoad = () => { img.style.opacity = '1'; };
            if (img.complete && img.naturalWidth > 0) {
                handleLoad();
            } else {
                img.addEventListener('load', handleLoad, { once: true });
            }
        } else if (masonryLayout && masonryLayout.layout === 'list') {
            // 列表模式：两列，缩略图在左（保持原始比例，不裁剪），详细信息在右
            card.style.left = masonryLayout.x + 'px';
            card.style.top = masonryLayout.y + 'px';
            card.style.width = masonryLayout.w + 'px';
            card.style.height = masonryLayout.h + 'px';

            // 计算缩略图宽高（保留原始比例，高度固定为 getThumbSize()）
            const imgW = imgData.width || (imgData.height ? Math.round(imgData.height * 4/3) : getThumbSize());
            const imgH = imgData.height || (imgData.width ? Math.round(imgData.width * 3/4) : getThumbSize());
            const ratio = (imgW && imgH && imgH > 0) ? imgW / imgH : 4/3;
            const thumbH = getThumbSize();
            const thumbW = Math.round(thumbH * ratio);

            wrapper.style.width = thumbW + 'px';
            wrapper.style.height = thumbH + 'px';
            wrapper.style.minWidth = thumbW + 'px';
            wrapper.style.maxHeight = thumbH + 'px';
            wrapper.style.overflow = 'hidden';
            wrapper.style.background = '#000';
            wrapper.style.display = 'block';
            wrapper.style.position = 'relative';
            wrapper.style.flexShrink = '0';

            img.style.position = 'absolute';
            img.style.inset = '0';
            img.style.width = '100%';
            img.style.height = '100%';
            img.style.objectFit = 'contain';

            img.style.opacity = '0';
            img.style.transition = 'opacity 0.25s ease';
            const handleListLoad = () => { img.style.opacity = '1'; };
            if (img.complete && img.naturalWidth > 0) {
                handleListLoad();
            } else {
                img.addEventListener('load', handleListLoad, { once: true });
            }
        } else if (masonryLayout && masonryLayout.layout === 'pinterest') {
            const item = masonryLayout.item;
            card.style.left = item.x + 'px';
            card.style.top = item.y + 'px';
            card.style.width = item.w + 'px';
            card.style.height = item.h + 'px';

            wrapper.style.position = 'absolute';
            wrapper.style.inset = '0';
            wrapper.style.overflow = 'hidden';
            wrapper.style.background = '#000';
            wrapper.style.display = 'block';

            img.style.position = 'absolute';
            img.style.inset = '0';
            img.style.width = '100%';
            img.style.height = '100%';
            img.style.objectFit = 'contain';

            // ★ 淡入
            img.style.opacity = '0';
            img.style.transition = 'opacity 0.25s ease';
            const handlePinterestLoad = () => { img.style.opacity = '1'; noteRealAspect(imgData, img); };
            if (img.complete && img.naturalWidth > 0) {
                handlePinterestLoad();
            } else {
                img.addEventListener('load', handlePinterestLoad, { once: true });
            }
        } else if (masonryLayout) {
            card.style.left = masonryLayout.x + 'px';
            card.style.top = masonryLayout.y + 'px';
            card.style.width = masonryLayout.w + 'px';
            card.style.height = masonryLayout.h + 'px';

            wrapper.style.position = 'absolute';
            wrapper.style.inset = '0';
            wrapper.style.overflow = 'hidden';
            wrapper.style.background = '#000';
            wrapper.style.display = 'block';

            img.style.position = 'absolute';
            img.style.inset = '0';
            img.style.width = '100%';
            img.style.height = '100%';
            img.style.objectFit = 'contain';

            // ★ 淡入（修复竞态：图片若已从缓存瞬间加载，load 事件不会再触发）
            img.style.opacity = '0';
            img.style.transition = 'opacity 0.25s ease';
            const handleMasonryLoad = () => { img.style.opacity = '1'; noteRealAspect(imgData, img); };
            if (img.complete && img.naturalWidth > 0) {
                handleMasonryLoad();
            } else {
                img.addEventListener('load', handleMasonryLoad, { once: true });
            }
        } else {
            wrapper.style.display = 'block';
            wrapper.style.background = '#000';
            wrapper.style.minHeight = '180px';
            img.style.width = '100%';
            img.style.display = 'block';
        }

        wrapper.appendChild(img);

        // 视频文件叠加播放图标
        if (imgData.isVideo) {
            const videoIcon = document.createElement('div');
            videoIcon.className = 'card-video-icon';
            videoIcon.innerHTML = '<svg viewBox="0 0 24 24" width="48" height="48"><polygon points="5,3 19,12 5,21" fill="white" opacity="0.9"/></svg>';
            wrapper.appendChild(videoIcon);
        }

        // 音频文件叠加音符图标
        if (imgData.isAudio) {
            const audioIcon = document.createElement('div');
            audioIcon.className = 'card-video-icon';
            audioIcon.innerHTML = '<svg viewBox="0 0 24 24" width="48" height="48"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z" fill="white" opacity="0.9"/></svg>';
            wrapper.appendChild(audioIcon);
        }

        card.appendChild(wrapper);

        // ★ card-info 骨架立即创建，占住最终高度，避免后续文字填充时卡片跳动
        const info = document.createElement('div');
        info.className = 'card-info';

        const filename = document.createElement('span');
        filename.className = 'card-filename';
        filename.title = imgData.name;
        // 用零宽空格占位，撑开行高但不显示实际文字
        filename.textContent = '​';

        const resolution = document.createElement('span');
        resolution.className = 'card-resolution';
        resolution.textContent = '​';

        const promptBadge = document.createElement('span');
        promptBadge.className = 'card-prompt-count-badge';
        promptBadge.style.display = 'none';

        info.appendChild(filename);
        info.appendChild(resolution);
        info.appendChild(promptBadge);
        card.appendChild(info);

        // ★ 文件名立即填充（数据已在内存，无需延迟）
        filename.textContent = imgData.name;
        filename.title = imgData.name;

        // ★ 列表模式：额外填充详细信息字段
        if (masonryLayout && masonryLayout.layout === 'list') {
            const format = (imgData.name || '').split('.').pop().toUpperCase();
            const dimensions = (imgData.width && imgData.height)
                ? `${imgData.width} × ${imgData.height}`
                : '';
            const sizeStr = formatFileSize(imgData.size || 0);
            const modTime = imgData.lastModified
                ? new Date(imgData.lastModified).toLocaleDateString()
                : '';
            const folderPath = imgData.folder || '';
            const rootPath = imgData.rootPath || '';

            // 用 card-info 填充详细信息
            const meta = document.createElement('div');
            meta.className = 'card-meta';

            const addMeta = (text) => {
                const span = document.createElement('span');
                span.className = 'card-meta-item';
                span.textContent = text;
                meta.appendChild(span);
            };

            if (dimensions) addMeta(dimensions);
            if (sizeStr) addMeta(sizeStr);
            if (format) addMeta(format);
            if (modTime) addMeta(modTime);

            info.appendChild(meta);

            // 文件夹路径（如果有）
            if (folderPath || rootPath) {
                const folder = document.createElement('div');
                folder.className = 'card-folder';
                folder.title = rootPath ? `${rootPath}/${folderPath}` : folderPath;
                folder.textContent = rootPath ? `${rootPath} / ${folderPath}` : folderPath;
                info.appendChild(folder);
            }

            // ★ 搜索模式：显示命中片段（命中词前后截取 + 高亮），帮助用户了解为何命中
            if (imgData._searchResult && imgData.prompt) {
                const kws = (typeof SearchModule !== 'undefined' && SearchModule.getCurrentKeywords) ? SearchModule.getCurrentKeywords() : [];
                const snippet = kws.length > 0 ? buildSearchSnippet(imgData.prompt, kws) : '';
                if (snippet) {
                    const sn = document.createElement('div');
                    sn.className = 'card-snippet';
                    sn.title = imgData.prompt;
                    sn.innerHTML = snippet;
                    info.appendChild(sn);
                }
            }

            // 隐藏 resolution 和 promptBadge（list 模式不需要）
            resolution.style.display = 'none';
        }

        // 把已创建的元素引用存到 card 上，供 _scheduleCardDetails 填充后续信息
        card._infoFilename = filename;
        card._infoResolution = resolution;
        card._infoPromptBadge = promptBadge;

        /**
         * 点击时按需解析 URL
         */
        async function resolveAndOpen(data) {
            if (!data.url && data.file) {
                try {
                    const objectUrl = URL.createObjectURL(data.file);
                    data.url = objectUrl;
                    data.thumbnailUrl = objectUrl;
                    data._loaded = true;
                } catch (err) {
                    console.warn('[Gallery] 创建 ObjectURL 失败:', data.name, err);
                }
            }
            if (typeof ImageViewer !== 'undefined' && ImageViewer.open) {
                ImageViewer.open(data);
            }
        }

        card.addEventListener('click', (e) => {
            if (isEditMode) {
                if (e.shiftKey) {
                    rangeSelect(imgData.path);
                } else if (e.ctrlKey || e.metaKey) {
                    toggleSelection(imgData.path);
                } else {
                    toggleSelection(imgData.path);
                }
            } else if (typeof DetailPanel !== 'undefined' && DetailPanel.getLocked && DetailPanel.getLocked()) {
                if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
                    resolveAndOpen(imgData);
                }
            } else {
                if (e.ctrlKey || e.metaKey) {
                    toggleSelection(imgData.path);
                } else if (e.shiftKey) {
                    rangeSelect(imgData.path);
                } else {
                    const currentDetail = (typeof DetailPanel !== 'undefined' && DetailPanel.getCurrentImage)
                        ? DetailPanel.getCurrentImage() : null;
                    if (currentDetail && currentDetail.path === imgData.path) {
                        resolveAndOpen(imgData);
                    } else {
                        if (onImageClick) {
                            setActiveImage(imgData.path);
                            onImageClick(imgData);
                        }
                    }
                }
            }
        });

        card.addEventListener('dblclick', (e) => {
            if (typeof DetailPanel !== 'undefined' && DetailPanel.getLocked && DetailPanel.getLocked()) {
                return;
            }
            resolveAndOpen(imgData);
        });

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            if (typeof ImageContextMenu !== 'undefined') {
                ImageContextMenu.show(e.clientX, e.clientY, imgData.path, imgData.rootPath, imgData.folder, imgData.url);
            }
        });

        // --- 拖拽：DownloadURL 格式（指定文件名+原图URL）+ 默认位图 fallback ---
        img.addEventListener('dragstart', (e) => {
            const ext = imgData.name.split('.').pop().toLowerCase();
            const mimeMap = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' };
            const mime = mimeMap[ext] || 'image/png';
            e.dataTransfer.setData('DownloadURL', mime + ':' + imgData.name + ':' + imgData.url);
            e.dataTransfer.setData('text/uri-list', imgData.url);
            e.dataTransfer.setData('text/plain', imgData.path);
            e.dataTransfer.effectAllowed = 'copy';
        });

        // ★ 延迟创建非核心 UI（overlay、操作按钮、文字信息）
        _scheduleCardDetails(card, wrapper, imgData);

        return card;
    }

    // ★ phase2
    // overlay / hoverActions / card-info（requestIdleCallback 延迟创建）
    function _scheduleCardDetails(card, wrapper, imgData) {
        // ★ 必须带 timeout：索引/缩略图生成期间主线程长期繁忙，无 timeout 的
        //   requestIdleCallback 会被无限推迟 → 收藏/标签按钮一直不出现、hover 无反应
        const schedule = window.requestIdleCallback
            ? function (cb) { return window.requestIdleCallback(cb, { timeout: 1500 }); }
            : function (cb) { return setTimeout(cb, 0); };
        const cancel = window.cancelIdleCallback || clearTimeout;
        let handle;

        function build() {
            // 卡片已从 DOM 移除（虚拟滚动回收），放弃构建
            if (!card.isConnected) return;
            // 复用卡片可能被重复调度 → 只构建一次，避免 overlay/按钮重复插入
            if (card._detailsBuilt) return;

            // --- card-info 文字填充（文件名已在 createImageCard 立即填充，此处补充分辨率等）---
            if (card._infoResolution && imgData.metadata && imgData.metadata.params && imgData.metadata.params['Size']) {
                card._infoResolution.textContent = imgData.metadata.params['Size'];
            }
            if (card._infoPromptBadge && showPromptCount) {
                getPromptCount(imgData.path).then(count => {
                    // ★ 显示 ≥1 的提示词版本数量（原为 ≥2，1 个版本也值得显示）
                    if (count >= 1 && card._infoPromptBadge && card.isConnected) {
                        card._infoPromptBadge.textContent = count;
                        card._infoPromptBadge.style.display = '';
                    }
                });
            }

            // --- overlay（hover 覆盖层）---
            // ★ 移除左下角多余的收藏星星：收藏状态已由右上角 fav-btn 高亮表达，
            //   底部渐变层保留（提升底部文字可读性），不再叠加重复的星标。
            const overlay = document.createElement('div');
            overlay.className = 'card-overlay';
            card._overlay = overlay;

            wrapper.appendChild(overlay);

            // --- hoverActions（悬停操作按钮）---
            const hoverActions = document.createElement('div');
            hoverActions.className = 'card-hover-actions';

            const favBtn = document.createElement('button');
            favBtn.className = 'card-action-btn fav-btn';
            favBtn.title = t('gallery.favorite_title');
            if (isFavCached(imgData.path)) {
                favBtn.innerHTML = '<span class="icon icon-favorite-on"></span>';
                favBtn.classList.add('active');
                favBtn.dataset.favorited = 'true';
            } else {
                favBtn.innerHTML = '<span class="icon icon-favorite-off"></span>';
                favBtn.dataset.favorited = 'false';
            }

            favBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const nowFav = await Storage.toggleFavorite(imgData.path);
                if (nowFav) {
                    favBtn.innerHTML = '<span class="icon icon-favorite-on"></span>';
                    favBtn.classList.add('active');
                    favBtn.dataset.favorited = 'true';
                    card.classList.add('favorite');
                    favoriteCache.set(imgData.path, true);
                    showToast(t('detail.favorited'), 'success');
                } else {
                    favBtn.innerHTML = '<span class="icon icon-favorite-off"></span>';
                    favBtn.classList.remove('active');
                    favBtn.dataset.favorited = 'false';
                    card.classList.remove('favorite');
                    favoriteCache.delete(imgData.path);
                    showToast(t('detail.unfavorited'), 'info');
                }
                // 如果正在按收藏筛选，取消收藏时刷新视图让卡片立即消失
                if (currentFavoriteFilter && !nowFav) refreshCurrentFilteredView();
            });

            const tagBtn = document.createElement('button');
            tagBtn.className = 'card-action-btn tag-btn';
            tagBtn.title = t('gallery.select_tag_title');
            tagBtn.innerHTML = '<span class="icon icon-tag"></span>';

            const tagDropdown = document.createElement('div');
            tagDropdown.className = 'card-tag-dropdown';
            tagDropdown._triggerBtn = tagBtn;
            // ★ 记在卡片上：下拉菜单挂在 document.body，卡片被淘汰时必须显式移除，
            //   否则它会一直留在页面里，并且通过 _triggerBtn 反向引用把整张卡片钉住。
            card._tagDropdown = tagDropdown;
            document.body.appendChild(tagDropdown);

            tagBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                document.querySelectorAll('.card-tag-dropdown.show').forEach(d => {
                    if (d !== tagDropdown) d.classList.remove('show');
                });
                if (tagDropdown.classList.contains('show')) {
                    tagDropdown.classList.remove('show');
                    return;
                }
                tagDropdown.innerHTML = '<div class="card-tag-dropdown-empty">' + t('gallery.loading') + '</div>';
                tagDropdown.classList.add('show');
                positionTagDropdown(tagDropdown, tagBtn);
                await populateTagDropdown(tagDropdown, imgData.path);
                positionTagDropdown(tagDropdown, tagBtn);
            });

            hoverActions.appendChild(favBtn);
            hoverActions.appendChild(tagBtn);
            wrapper.appendChild(hoverActions);
            card._hoverActions = hoverActions;

            card._detailsBuilt = true; // 复用卡片时据此判断要不要补建
        }

        handle = schedule(build);
        // 保存 handle 以便必要时取消（卡片被移除时不做无效构建）
        card._detailsHandle = handle;
        card._detailsCancel = cancel;
    }

    // ===== 标签下拉菜单自适应定位 =====
    function positionTagDropdown(dropdown, button) {
        const btnRect = button.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const itemCount = dropdown.querySelectorAll('.card-tag-dropdown-item').length;
        // 动态列数：≤10 个标签单列，>10 个双列（忽略手动列模式切换）
        const cols = itemCount > 10 ? 2 : 1;
        const ddWidth = cols === 2 ? 380 : 220;

        dropdown.style.columnCount = '';
        dropdown.style.gridTemplateColumns = cols === 2 ? '1fr 1fr' : '1fr';
        dropdown.style.width = ddWidth + 'px';
        dropdown.style.left = '';
        dropdown.style.right = '';
        dropdown.style.top = '';
        dropdown.style.bottom = '';
        dropdown.style.maxHeight = '';

        // 当标签少于 targetVisible 时，不设 maxHeight，让内容自然展示
        // 当标签超出 targetVisible 时，限制高度并滚动
        const targetVisible = 50;
        if (itemCount > targetVisible) {
            const rowH = 44;
            const targetRows = Math.ceil(targetVisible / cols);
            const maxH = Math.min(targetRows * rowH + 20, vh * 0.82);
            dropdown.style.maxHeight = maxH + 'px';
        } else {
            dropdown.style.maxHeight = 'none';
        }

        // 水平方向：优先右展，不够则左展
        const spaceRight = vw - btnRect.left;
        const spaceLeft = btnRect.right;

        if (spaceRight >= ddWidth + 8) {
            dropdown.style.left = btnRect.left + 'px';
        } else if (spaceLeft >= ddWidth + 8) {
            dropdown.style.left = (btnRect.right - ddWidth) + 'px';
        } else if (spaceRight >= spaceLeft) {
            dropdown.style.left = btnRect.left + 'px';
            dropdown.style.width = Math.min(ddWidth, spaceRight - 8) + 'px';
            dropdown.style.gridTemplateColumns = '1fr';
        } else {
            dropdown.style.left = (btnRect.right - Math.min(ddWidth, spaceLeft - 8)) + 'px';
            dropdown.style.width = Math.min(ddWidth, spaceLeft - 8) + 'px';
            dropdown.style.gridTemplateColumns = '1fr';
        }

        // 垂直方向：优先下展，不够则上展
        const spaceBelow = vh - btnRect.bottom;
        const spaceAbove = btnRect.top;
        if (dropdown.style.maxHeight === 'none') {
            if (spaceBelow >= spaceAbove) {
                dropdown.style.top = (btnRect.bottom + 4) + 'px';
            } else {
                dropdown.style.bottom = (vh - btnRect.top + 4) + 'px';
            }
        } else {
            const currentMaxH = parseFloat(dropdown.style.maxHeight);
            if (spaceBelow >= currentMaxH + 8 || spaceBelow >= spaceAbove) {
                dropdown.style.top = (btnRect.bottom + 4) + 'px';
                dropdown.style.maxHeight = Math.min(currentMaxH, spaceBelow - 8) + 'px';
            } else {
                dropdown.style.bottom = (vh - btnRect.top + 4) + 'px';
                dropdown.style.maxHeight = Math.min(currentMaxH, spaceAbove - 8) + 'px';
            }
        }

        // 裁剪到视口内
        const leftVal = parseFloat(dropdown.style.left) || 0;
        if (leftVal < 4) dropdown.style.left = '4px';
        const actualWidth = parseFloat(dropdown.style.width);
        if (leftVal + actualWidth > vw - 4) {
            dropdown.style.left = Math.max(4, vw - actualWidth - 4) + 'px';
        }
    }

    // ===== 填充标签下拉菜单 =====
    async function populateTagDropdown(dropdown, imagePath) {
        try {
            const allTags = await Storage.getAllTags();
            const imageTags = await Storage.getTagsForImage(imagePath);
            const imageTagIds = new Set(imageTags.map(t => t.id));

            if (!allTags || allTags.length === 0) {
                dropdown.innerHTML = '<div class="card-tag-dropdown-empty">' + t('detail.no_tags_create_first') + '</div>';
                return;
            }

            dropdown.innerHTML = '';

            for (const tag of allTags) {
                const item = document.createElement('div');
                item.className = 'card-tag-dropdown-item';
                if (imageTagIds.has(tag.id)) {
                    item.classList.add('checked');
                }

                if (tag.tagType === 'html') {
                    // HTML tag: 按比例缩放到下拉菜单宽度
                    const origW = tag.htmlWidth || 120;
                    const origH = tag.htmlHeight || 40;
                    const maxW = 160;
                    const scale = Math.min(1, maxW / origW);
                    const w = Math.round(origW * scale);
                    const h = Math.round(origH * scale);
                    item.style.cssText = 'min-height:' + (h + 8) + 'px;display:flex;align-items:center;gap:6px;padding:4px 8px;';
                    item.title = tag.name;
                    const htmlBox = document.createElement('span');
                    htmlBox.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:' + w + 'px;height:' + h + 'px;overflow:hidden;vertical-align:middle;border:1px solid var(--border-color);border-radius:2px;flex-shrink:0;';
                    const isFill = !!tag.htmlFill;
                    const inner = document.createElement('div');
                    inner.style.cssText = isFill
                        ? 'width:100%;height:100%;transform-origin:center center;'
                        : 'display:inline-block;transform-origin:center center;';
                    if (isFill) htmlBox.style.position = 'relative';
                    htmlBox.appendChild(inner);
                    const scopeId = 'dd-tag-scope-' + tag.id;
                    htmlBox.setAttribute('data-tag-scope', scopeId);
                        let processedCode = (typeof WailsBridge !== 'undefined' && WailsBridge.prepareHtmlTagCode)
                            ? WailsBridge.prepareHtmlTagCode(tag.htmlCode || '', tag.htmlImageUrls) : (tag.htmlCode || '');
                    let scopedHtml = processedCode.replace(/<style([^>]*)>/g, (_, attrs) => {
                        return '<style' + attrs + ' data-scope="' + scopeId + '">';
                    });
                    inner.innerHTML = scopedHtml;
                    inner.querySelectorAll('style[data-scope]').forEach(styleEl => {
                        const raw = styleEl.textContent;
                        if (!raw) return;
                        let scoped = (typeof WailsBridge !== 'undefined' && WailsBridge.scopeHtmlTagCss)
                            ? WailsBridge.scopeHtmlTagCss(raw, scopeId, isFill) : raw;
                        styleEl.textContent = (typeof WailsBridge !== 'undefined' && WailsBridge.fixRelativeUrls) ? WailsBridge.fixRelativeUrls(scoped) : scoped;
                        styleEl.removeAttribute('data-scope');
                    });
            // ★ 安全：不执行 HTML 标签中的 <script>，纯展示定位
            inner.querySelectorAll('script').forEach(s => s.remove());
                    requestAnimationFrame(() => {
                        if (isFill) {
                            // ★ 填满容器模式：自适应缩放内容到容器内（图片加载后自动重算）
                            if (typeof WailsBridge !== 'undefined' && WailsBridge.fitHtmlTagContentAfterImages) {
                                WailsBridge.fitHtmlTagContentAfterImages(inner, w, h);
                            }
                            return;
                        }
                        // 等比缩放
                        const rect = inner.getBoundingClientRect();
                        const nw = rect.width || w;
                        const nh = rect.height || h;
                        const scale = Math.min(w / nw, h / nh, 1);
                        inner.style.transform = `scale(${scale})`;
                    });
                    item.appendChild(htmlBox);
                } else if (tag.tagType === 'avatar') {
                    // Avatar tag: match sidebar style (compact version)
                    const shape = tag.shape || 'round';
                    const rad = shape === 'sharp' ? 2 : shape === 'soft' ? 6 : 14;
                    const thumbRad = shape === 'sharp' ? 2 : shape === 'soft' ? 4 : 10;
                    const itemBg = tag.bgColor || 'var(--bg-secondary)';

                    // Outer wrapper matching sidebar tag-item-avatar
                    const avWrap = document.createElement('span');
                    avWrap.style.cssText = `display:inline-flex;align-items:center;gap:0;background:${itemBg};border:0.5px solid var(--border-color);border-radius:${rad}px;overflow:hidden;padding:0;flex-shrink:0;`;

                    if (tag.avatarData) {
                        const avImg = document.createElement('img');
                        avImg.src = (typeof WailsBridge !== 'undefined' && WailsBridge.getAvatarUrl)
                            ? WailsBridge.getAvatarUrl(tag.avatarData) : tag.avatarData;
                        avImg.style.cssText = `width:24px;height:24px;border-radius:${thumbRad}px 0 0 ${thumbRad}px;object-fit:cover;flex-shrink:0;`;
                        avWrap.appendChild(avImg);
                    } else {
                        const avInit = document.createElement('span');
                        avInit.style.cssText = `width:24px;height:24px;border-radius:${thumbRad}px 0 0 ${thumbRad}px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:500;flex-shrink:0;background:${itemBg};color:${tag.color || '#fff'};`;
                        avInit.textContent = (tag.name || '?')[0].toUpperCase();
                        avWrap.appendChild(avInit);
                    }

                    if (tag.showName !== false) {
                        const avName = document.createElement('span');
                        avName.textContent = tag.name;
                        avName.style.cssText = `font-size:12px;font-weight:500;padding:0 10px;white-space:nowrap;color:${tag.color || '#ffffff'};background:${itemBg};border-radius:0 ${rad}px ${rad}px 0;`;
                        avWrap.appendChild(avName);
                    }
                    item.appendChild(avWrap);
                } else {
                    // Mini tag badge preview
                    const miniTag = document.createElement('span');
                    miniTag.className = 'tag-badge tag-size-sm';
                    if (typeof TagStyle !== 'undefined') {
                        TagStyle.apply(miniTag, tag);
                    } else {
                        miniTag.style.background = tag.color || '#9b59b6';
                        miniTag.style.color = '#fff';
                    }
                    var isIconOnly = tag.iconOnly || (!tag.name && tag.icon);
                    var iconSize = isIconOnly && tag.iconOnlySize ? tag.iconOnlySize : null;
                    if (tag.icon) {
                        if (tag.icon.indexOf('data:') === 0) {
                            var iconImg = document.createElement('img');
                            iconImg.className = 'tag-icon-img';
                            iconImg.src = tag.icon;
                            iconImg.alt = '';
                            if (iconSize) { iconImg.style.height = iconSize + 'px'; }
                            miniTag.appendChild(iconImg);
                        } else {
                            miniTag.textContent = tag.icon + ' ';
                        }
                    }
                    if (tag.showName !== false) {
                        const tagName = document.createElement('span');
                        tagName.textContent = tag.name;
                        miniTag.appendChild(tagName);
                    }
                    item.appendChild(miniTag);
                }

                item.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    if (imageTagIds.has(tag.id)) {
                        await Storage.removeTagFromImage(imagePath, tag.id);
                        item.classList.remove('checked');
                        imageTagIds.delete(tag.id);
                        showToast(t('toast.tag_removed_with_name').replace('{name}', tag.name), 'info');
                        // 如果正在按标签筛选且移除的是当前筛选标签，刷新视图
                        if (currentTagFilter === tag.id) refreshCurrentFilteredView();
                    } else {
                        await Storage.addTagToImage(imagePath, tag.id);
                        item.classList.add('checked');
                        imageTagIds.add(tag.id);
                        showToast(t('toast.tag_added_with_name').replace('{name}', tag.name), 'success');
                    }
                });

                dropdown.appendChild(item);
            }
        } catch (err) {
            console.error('[Gallery] 加载标签失败:', err);
            dropdown.innerHTML = '<div class="card-tag-dropdown-empty">' + t('detail.folder_load_failed') + '</div>';
        }
    }

    // ==================== 选择管理 ====================

    function toggleSelection(path) {
        if (selectedImages.has(path)) {
            selectedImages.delete(path);
        } else {
            selectedImages.add(path);
        }
        updateSelectionUI();
    }

    function rangeSelect(path) {
        const displayImages = isFilteringActive ? filteredImages : images;
        const clickedIndex = displayImages.findIndex(img => img.path === path);
        if (clickedIndex === -1) return;

        let minSelected = clickedIndex;
        let maxSelected = clickedIndex;
        for (const selPath of selectedImages) {
            const idx = displayImages.findIndex(img => img.path === selPath);
            if (idx !== -1) {
                minSelected = Math.min(minSelected, idx);
                maxSelected = Math.max(maxSelected, idx);
            }
        }

        for (let i = minSelected; i <= maxSelected; i++) {
            selectedImages.add(displayImages[i].path);
        }
        updateSelectionUI();
    }

    function selectAll() {
        const displayImages = isFilteringActive ? filteredImages : images;
        for (const img of displayImages) {
            selectedImages.add(img.path);
        }
        updateSelectionUI();
    }

    function clearSelection() {
        selectedImages.clear();
        updateSelectionUI();
    }

    function setActiveImage(path) {
        if (activeImagePath === path) return;
        // 移除旧高亮
        if (activeImagePath) {
            const oldCard = galleryGrid.querySelector(`.image-card[data-path="${CSS.escape(activeImagePath)}"]`);
            if (oldCard) oldCard.classList.remove('active');
        }
        activeImagePath = path;
        // 添加新高亮
        const newCard = galleryGrid.querySelector(`.image-card[data-path="${CSS.escape(path)}"]`);
        if (newCard) newCard.classList.add('active');
    }

    function scrollToImage(path) {
        setActiveImage(path);
        const card = galleryGrid.querySelector(`.image-card[data-path="${CSS.escape(path)}"]`);
        if (card) {
            card.scrollIntoView({ block: 'center', behavior: 'instant' });
        }
    }

    // 在当前视图数据中查找图片索引（过滤视图用 filteredImages，否则用 images）
    function findImageIndexInView(path) {
        const arr = isFilteringActive ? filteredImages : images;
        for (let i = 0; i < arr.length; i++) {
            if (arr[i].path === path) return i;
        }
        // 过滤视图中没有 → 回退到全量已加载池
        if (isFilteringActive) {
            for (let i = 0; i < images.length; i++) {
                if (images[i].path === path) return i;
            }
        }
        return -1;
    }

    /**
     * 定位并滚动到指定图片：目标图未加载时逐批加载到它，再按当前布局滚动到其位置并高亮。
     * 供侧边栏预览图点击"追踪图片"使用。
     * @param {string} path - 图片完整路径
     * @returns {Promise<boolean>} 是否定位成功
     */
    async function revealImage(path) {
        if (!path) return false;
        console.log('[reveal] 定位图片, path =', path, '| 当前文件夹 =', currentFolderFilter, '| 筛选 =', isFilteringActive, '| 已加载 =', images.length, '| 视图中 =', (isFilteringActive ? filteredImages : images).length);
        // 1. 确保目标图已加载（未加载则触发分页加载，直到出现在当前视图或没有更多）
        let idx = findImageIndexInView(path);
        let guard = 0;
        while (idx < 0 && folderLoadTotal > 0 && folderLoadOffset < folderLoadTotal && guard < 200) {
            const before = isFilteringActive ? filteredImages.length : images.length;
            await loadMoreFolderImages();
            const after = isFilteringActive ? filteredImages.length : images.length;
            if (after === before) {
                // 本次未加载到新数据（可能在途/被守卫跳过）→ 稍等再试
                await new Promise(resolve => setTimeout(resolve, 60));
            }
            idx = findImageIndexInView(path);
            guard++;
        }
        console.log('[reveal] 查找结束, idx =', idx, '| 已加载 =', images.length, '| 还有更多 =', folderLoadTotal > 0 && folderLoadOffset < folderLoadTotal);
        if (idx < 0) {
            // 数据里没有（可能不在当前筛选视图）→ 退化为直接滚动已渲染卡片
            scrollToImage(path);
            return false;
        }
        // 2. 按当前布局把索引换算成滚动位置（目标行上方留 ~80px 余量）
        let top = 0;
        if (currentLayout === 'grid') {
            const cols = getColumnCount();
            const row = Math.floor(idx / cols);
            top = Math.max(0, row * ((getThumbSize() + 36) + 8) - 80);
        } else if (masonryLayout && masonryLayout[idx] && masonryLayout[idx].y != null) {
            top = Math.max(0, masonryLayout[idx].y - 80);
        } else if (galleryScroll) {
            // 兜底：按已加载比例估算
            const arr = isFilteringActive ? filteredImages : images;
            const ratio = arr.length > 1 ? idx / (arr.length - 1) : 0;
            top = ratio * galleryScroll.scrollHeight;
        }
        scrollTop = top;
        if (galleryScroll) galleryScroll.scrollTop = top;
        // 3. 等一帧让虚拟滚动渲染目标区域后，精确居中并高亮
        await new Promise(resolve => requestAnimationFrame(resolve));
        render();
        scrollToImage(path);
        return true;
    }

    function updateSelectionUI() {
        const cards = galleryGrid.querySelectorAll('.image-card');
        cards.forEach(card => {
            const path = card.dataset.path;
            card.classList.toggle('selected', selectedImages.has(path));
        });

        if (selectedImages.size > 0) {
            Sidebar.showBatchActions(selectedImages.size);
        } else {
            Sidebar.hideBatchActions();
        }

        if (onSelectionChange) {
            onSelectionChange(Array.from(selectedImages));
        }
    }

    function getSelectedImages() {
        const displayImages = isFilteringActive ? filteredImages : images;
        return displayImages.filter(img => selectedImages.has(img.path));
    }

    // ==================== 批量操作 ====================

    async function batchAddTag(tagId) {
        const selected = getSelectedImages();
        for (const img of selected) {
            await Storage.addTagToImage(img.path, tagId);
        }
        showToast(t('toast.batch_images_tagged').replace('{n}', selected.length), 'success');
    }

    async function batchToggleFavorite() {
        const selected = getSelectedImages();
        if (selected.length === 0) {
            showToast(t('toast.no_selection'), 'warning');
            return;
        }
        const paths = selected.map(img => img.path);
        // ★ 单事务批量写入，替代逐张 IPC（全选几百张时不再卡顿）
        await Storage.setFavoritesBatch(paths, true);
        favoriteCacheDirty = true;
        showToast(t('toast.batch_images_favorited').replace('{n}', selected.length), 'success');
        render();
    }

    async function batchRemoveFavorite() {
        const selected = getSelectedImages();
        if (selected.length === 0) {
            showToast(t('toast.no_selection'), 'warning');
            return;
        }
        const paths = selected.map(img => img.path);
        await Storage.setFavoritesBatch(paths, false);
        favoriteCacheDirty = true;
        clearSelection();
        await refreshCurrentFilteredView();
        showToast(t('toast.batch_images_unfavorited').replace('{n}', selected.length), 'success');
    }

    async function batchRemoveTag(tagId) {
        const selected = getSelectedImages();
        if (selected.length === 0) {
            showToast(t('toast.no_selection'), 'warning');
            return;
        }
        let removedCount = 0;
        for (const img of selected) {
            try {
                await Storage.removeTagFromImage(img.path, tagId);
                removedCount++;
            } catch (e) {
                // 该图片可能没有此标签，跳过
            }
        }
        clearSelection();
        await refreshCurrentFilteredView();
        showToast(t('toast.batch_tag_removed').replace('{n}', removedCount), 'success');
    }

    async function batchMove(targetFolderPath) {
        const selected = getSelectedImages();
        if (selected.length === 0) {
            showToast(t('toast.no_selection'), 'warning');
            return;
        }

        const paths = selected.map(img => img.path);

        let result;
        try {
            if (typeof WailsBridge !== 'undefined') {
                result = await WailsBridge.moveFiles(paths, targetFolderPath);
            } else {
                showToast(t('toast.move_not_supported'), 'error');
                return;
            }
        } catch (err) {
            console.error('[Gallery] batchMove error:', err);
            showToast(t('toast.move_failed') + ': ' + err.message, 'error');
            return;
        }

        if (!result || !result.success) {
            const errors = (result && result.errors) ? result.errors.join('; ') : '未知错误';
            showToast(t('toast.move_failed') + ': ' + errors, 'error');
            return;
        }

        let msg = `已移动 ${result.movedCount} 张图片`;
        if (result.errors && result.errors.length > 0) {
            msg += `，${result.errors.length} 个失败`;
        }
        showToast(msg, 'success');

        clearSelection();

        // ★ 实时刷新：重拉目标文件夹与各源文件夹的数据，并按当前视图重渲染
        const affected = [targetFolderPath, ...selected.map(img => imageFolderKey(img))];
        await refreshAfterFileOp(affected);
        if (typeof Sidebar !== 'undefined' && Sidebar.refreshFolderTree) {
            await Sidebar.refreshFolderTree();
        }
    }

    async function batchCopy(targetFolderPath) {
        const selected = getSelectedImages();
        if (selected.length === 0) {
            showToast(t('toast.no_selection'), 'warning');
            return;
        }

        const paths = selected.map(img => img.path);

        let result;
        try {
            if (typeof WailsBridge !== 'undefined') {
                result = await WailsBridge.copyFiles(paths, targetFolderPath);
            } else {
                showToast(t('toast.copy_not_supported'), 'error');
                return;
            }
        } catch (err) {
            console.error('[Gallery] batchCopy error:', err);
            showToast(t('toast.copy_failed') + ': ' + err.message, 'error');
            return;
        }

        if (!result || !result.success) {
            const errors = (result && result.errors) ? result.errors.join('; ') : '未知错误';
            showToast(t('toast.copy_failed') + ': ' + errors, 'error');
            return;
        }

        let msg = `已复制 ${result.movedCount} 张图片`;
        if (result.errors && result.errors.length > 0) {
            msg += `，${result.errors.length} 个失败`;
        }
        showToast(msg, 'success');

        clearSelection();

        // ★ 实时刷新：重拉目标文件夹（源不变），并按当前视图重渲染
        const affected = [targetFolderPath, ...selected.map(img => imageFolderKey(img))];
        await refreshAfterFileOp(affected);
        if (typeof Sidebar !== 'undefined' && Sidebar.refreshFolderTree) {
            await Sidebar.refreshFolderTree();
        }
    }

    async function batchDelete() {
        const selected = getSelectedImages();
        if (!confirm(t('batch.confirm_delete_disk').replace('{n}', selected.length))) return;

        // 收集要删除的 image ID，调用后端：删除磁盘文件 + 清理缩略图/数据库/用户数据
        const ids = selected.map(img => img.id || img.ID).filter(Boolean);
        let result = null;
        try {
            result = await WailsBridge.removeImageFiles(ids);
        } catch (err) {
            console.error('[Gallery] 后端删除失败:', err);
        }
        // 删除失败的文件（保留在图库中，不清理内存记录）
        const failedPaths = new Set((result && result.errors) || []);

        for (const img of selected) {
            if (failedPaths.has(img.path)) continue;
            try {
                if (img.thumbnailUrl && img.thumbnailUrl.startsWith('blob:')) {
                    URL.revokeObjectURL(img.thumbnailUrl);
                }
                images = images.filter(i => i.path !== img.path);
                selectedImages.delete(img.path);
            } catch (err) {
                console.error('[Gallery] 删除失败:', img.path, err);
            }
        }

        importedRoots = importedRoots.filter(root => images.some(img => img.rootId === root.rootId));

        if (currentFolderFilter && !images.some(img => img.path === currentFolderFilter || img.path.startsWith(currentFolderFilter + '/'))) {
            currentFolderFilter = null;
        }

        clearSelection();
        if (currentTagFilter || currentFavoriteFilter) {
            await refreshCurrentFilteredView();
        } else {
            applyCurrentFilter();
            render();
        }
        if (typeof Sidebar !== 'undefined' && Sidebar.refreshFolderTree) {
            await Sidebar.refreshFolderTree();
        }
        if (failedPaths.size > 0) {
            showToast(t('toast.delete_failed') + ': ' + failedPaths.size, 'error');
        } else {
            showToast(t('toast.batch_images_deleted').replace('{n}', selected.length), 'success');
        }
    }

    // ==================== 批量反推 ====================

    function updateBatchProgressUI() {
        const bar = document.getElementById('batchProgress');
        const text = document.getElementById('batchProgressText');
        const fill = document.getElementById('batchProgressFill');
        const btnPause = document.getElementById('btnBatchPause');
        if (bar) bar.style.display = 'flex';
        const progress = batchCompleted + batchFailed;
        if (text) text.textContent = batchFailed > 0 ? `${progress}/${batchTotal} (${t('toast.batch_failed_short').replace('{n}', batchFailed)})` : `${progress}/${batchTotal}`;
        if (fill) fill.style.width = batchTotal > 0 ? `${(progress / batchTotal) * 100}%` : '0%';
        if (btnPause) {
            btnPause.innerHTML = batchPaused
                ? '<span class="icon icon-play"></span>'
                : '<span class="icon icon-pause"></span>';
            btnPause.title = batchPaused ? '继续' : '暂停';
        }
    }

    function hideBatchProgressUI() {
        const bar = document.getElementById('batchProgress');
        if (bar) bar.style.display = 'none';
    }

    async function startBatchReverse() {
        // 重入保护：batchRunning 只写不读会导致多任务并发互踩共享状态
        if (batchRunning) {
            showToast(t('toast.batch_already_running'), 'warning');
            return;
        }

        const selected = getSelectedImages();
        if (selected.length === 0) {
            showToast(t('toast.select_image_first'), 'warning');
            return;
        }

        // 获取 API 配置
        let config = null;
        try {
            if (typeof Storage !== 'undefined') {
                const activeId = await Storage.getSetting('activeApiConfigId', null);
                if (activeId) {
                    const configs = await Storage.getAllApiConfigs();
                    config = configs.find(c => c.id === activeId) || null;
                }
                if (!config) config = await Storage.getDefaultApiConfig();
            }
        } catch (err) {
            console.error('[Gallery] 读取 API 配置失败:', err);
            showToast(t('detail.api_not_configured'), 'warning');
            return;
        }
        if (!config) {
            showToast(t('detail.api_not_configured'), 'warning');
            if (typeof Sidebar !== 'undefined') Sidebar.switchTab('api');
            return;
        }

        // 初始化
        batchQueue = selected.slice();
        batchTotal = batchQueue.length;
        batchCompleted = 0;
        batchFailed = 0;
        batchRunning = true;
        batchPaused = false;
        batchStopped = false;
        batchAbortController = new AbortController();

        // 退出编辑模式，显示进度条
        exitEditMode();
        updateBatchProgressUI();

        // 绑定暂停/停止按钮
        const btnPause = document.getElementById('btnBatchPause');
        const btnStop = document.getElementById('btnBatchStop');
        const onPause = () => {
            batchPaused = !batchPaused;
            updateBatchProgressUI();
            if (!batchPaused && batchResolve) batchResolve();
        };
        const onStop = () => {
            batchStopped = true;
            batchPaused = false;
            // 中断当前正在进行的 API 请求（否则要等超时+重试自然结束）
            if (batchAbortController) batchAbortController.abort();
            if (batchResolve) batchResolve();
        };
        if (btnPause) btnPause.addEventListener('click', onPause);
        if (btnStop) btnStop.addEventListener('click', onStop);

        showToast(t('toast.batch_prompt_start').replace('{n}', batchTotal), 'info');

        try {
            // 逐个处理
            for (const img of batchQueue) {
                if (batchStopped) break;

                while (batchPaused && !batchStopped) {
                    await new Promise(r => { batchResolve = r; });
                }
                if (batchStopped) break;

                try {
                    const result = await processBatchImage(img, config, batchAbortController.signal);
                    batchCompleted++;
                    if (typeof WailsBridge !== 'undefined' && WailsBridge.appendReverseLog) {
                        // 成功日志记录实际反推结果（截断，避免日志文件膨胀）
                        const summary = result.positivePrompt || '';
                        WailsBridge.appendReverseLog(img.name, img.path, summary).catch(() => {});
                    }
                } catch (err) {
                    console.warn('[Gallery] 批量反推失败:', img.name, err.message);
                    if (err.message === '已取消') {
                        // 用户主动停止：不计为失败
                    } else {
                        batchFailed++;
                    }
                    const errMsg = err.message || String(err);
                    if (typeof WailsBridge !== 'undefined' && WailsBridge.appendReverseLog) {
                        WailsBridge.appendReverseLog(img.name, img.path, errMsg).catch(() => {});
                    }
                }
                updateBatchProgressUI();
            }

            // 完成
            const msg = batchStopped
                ? t('toast.batch_prompt_stopped').replace('{done}', batchCompleted).replace('{total}', batchTotal) + (batchFailed > 0 ? t('toast.batch_failed_suffix').replace('{n}', batchFailed) : '')
                : t('toast.batch_prompt_completed').replace('{done}', batchCompleted).replace('{total}', batchTotal) + (batchFailed > 0 ? t('toast.batch_failed_suffix').replace('{n}', batchFailed) : '');
            showToast(msg, batchStopped ? 'warning' : 'success');
        } finally {
            batchRunning = false;
            batchResolve = null;
            batchAbortController = null;
            // 延迟隐藏进度条；期间若新任务启动会先清掉本定时器
            if (batchHideTimer) clearTimeout(batchHideTimer);
            batchHideTimer = setTimeout(() => {
                batchHideTimer = null;
                if (!batchRunning) hideBatchProgressUI();
            }, 3000);
            // 解绑按钮（放 finally，异常路径也不残留监听器）
            if (btnPause) btnPause.removeEventListener('click', onPause);
            if (btnStop) btnStop.removeEventListener('click', onStop);
        }
    }

    async function processBatchImage(img, config, signal) {
        // 获取 base64
        let base64;
        if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
            try {
                const fileData = await WailsBridge.getImageFile(img.id);
                if (fileData && fileData.data) base64 = fileData.data;
            } catch (e) {}
        }
        if (!base64 && img.file) {
            base64 = await ApiService.fileToBase64(img.file);
        }
        if (!base64 && img.url) {
            base64 = await ApiService.urlToBase64(img.url);
        }
        if (!base64) throw new Error('无法获取图片数据');

        // 调用 AI API
        const result = await ApiService.reversePrompt(base64, config, signal);

        // 空结果不落库：解析失败产生的空 prompt 会污染版本列表
        if (!result.positivePrompt && !result.negativePrompt) {
            throw new Error('API 返回了空的反推结果');
        }

        // 保存提示词；写回失败时先把结果记进日志，避免 API 已扣费但结果丢失
        try {
            await Storage.addPromptVersion(img.path, {
                positivePrompt: result.positivePrompt || '',
                negativePrompt: result.negativePrompt || '',
                source: 'ai_generated'
            });
        } catch (saveErr) {
            console.error('[Gallery] 反推结果保存失败:', img.name, saveErr);
            if (typeof WailsBridge !== 'undefined' && WailsBridge.appendReverseLog) {
                WailsBridge.appendReverseLog(img.name, img.path,
                    '[保存失败] ' + (result.positivePrompt || '')).catch(() => {});
            }
            throw new Error('反推成功但保存失败: ' + (saveErr.message || saveErr));
        }
        return result;
    }

    // ==================== 工具函数 ====================

    function isImageFileObject(file) {
        const ext = '.' + (file.name.split('.').pop() || '').toLowerCase();
        return IMAGE_EXTENSIONS.has(ext) || VIDEO_EXTENSIONS.has(ext);
    }

    function normalizeRelativePath(relativePath) {
        return String(relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    }

    function getRootNameFromFiles(files) {
        const sample = normalizeRelativePath(files[0]?.webkitRelativePath || files[0]?.name || '');
        const parts = sample.split('/').filter(Boolean);
        if (parts.length > 1) {
            return parts[0];
        }

        const folderHint = files[0]?.path || files[0]?.name || '';
        if (typeof folderHint === 'string' && folderHint.includes('/')) {
            return folderHint.split('/')[0] || '未命名文件夹';
        }

        return '导入文件夹';
    }

    function parseRelativePath(relativePath, rootName, hasStructuredRelativePaths = true) {
        const normalized = normalizeRelativePath(relativePath);

        if (!hasStructuredRelativePaths) {
            const fileName = normalized.split('/').filter(Boolean).pop() || '';
            return {
                relativePath: fileName,
                folder: '',
                fullPath: `${rootName}/${fileName}`
            };
        }

        const parts = normalized.split('/').filter(Boolean);
        const withoutRoot = parts[0] === rootName ? parts.slice(1) : parts;
        const fileName = withoutRoot[withoutRoot.length - 1] || parts[parts.length - 1] || '';
        const folderParts = withoutRoot.slice(0, -1);
        const folder = folderParts.join('/');
        const fullPath = folder ? `${rootName}/${folder}/${fileName}` : `${rootName}/${fileName}`;
        const relative = folder ? `${folder}/${fileName}` : fileName;

        return {
            relativePath: relative,
            folder,
            fullPath
        };
    }

    function createLocalImageId(relativePath, file) {
        const base = `${relativePath}::${file.size || 0}::${file.lastModified || 0}`;
        let hash = 0;
        for (let i = 0; i < base.length; i++) {
            hash = ((hash << 5) - hash) + base.charCodeAt(i);
            hash |= 0;
        }
        return 'local_' + Math.abs(hash);
    }

    function sortFolderNodes(nodes) {
        nodes.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        for (const node of nodes) {
            if (node.children && node.children.length > 0) {
                sortFolderNodes(node.children);
            }
        }
    }

    function releaseImagesByRoot(rootPath) {
        const rootImages = images.filter(img => img.rootPath === rootPath || img.rootId === rootPath);
        for (const img of rootImages) {
            if (img._loaded && img.thumbnailUrl && img.thumbnailUrl.startsWith('blob:')) {
                URL.revokeObjectURL(img.thumbnailUrl);
            }
            img.url = null;
            img.thumbnailUrl = null;
            img._loaded = false;
            selectedImages.delete(img.path);
        }
    }

    function showLoading(show) {
        loadingIndicator.style.display = show ? 'flex' : 'none';
    }

    // ============ 后台操作状态徽标（图廊工具栏） ============
    // 让用户知道"导入后磁盘/CPU 忙碌、出图很快"的原因：文件夹扫描/导入、
    // 自动预生成缩略图。扫描状态来自 scan:start/scan:complete；
    // 预生成状态来自 GetPreGenStatus（由 thumb:progress 触发查询，运行中自续轮询）。
    let _bgOpScanning = false;
    let _bgOpPregenStatus = null;
    let _bgOpPregenTimer = null;
    let _bgOpPregenQueryAt = 0;

    function updateBgOpStatus() {
        if (!bgOpStatusEl) return;
        const t = (typeof I18n !== 'undefined' ? I18n.t : (s) => s);
        if (_bgOpScanning) {
            bgOpStatusEl.textContent = t('status.bgop.scan');
            bgOpStatusEl.style.display = 'inline-flex';
            return;
        }
        if (_bgOpPregenStatus && (_bgOpPregenStatus.running || _bgOpPregenStatus.autoRunning)) {
            // 手动预生成用 running/done/total；自动预生成（导入后）用 autoRunning/autoDone/autoTotal
            const manual = _bgOpPregenStatus.running;
            const done = manual ? _bgOpPregenStatus.done : _bgOpPregenStatus.autoDone;
            const total = manual ? _bgOpPregenStatus.total : _bgOpPregenStatus.autoTotal;
            const rawFolder = manual ? _bgOpPregenStatus.folder : _bgOpPregenStatus.autoFolder;
            const folderName = (rawFolder || '').split(/[\\/]/).pop();
            const label = t('status.bgop.pregen').replace('{done}', done || 0).replace('{total}', total || 0);
            bgOpStatusEl.textContent = folderName ? label + ' · ' + folderName : label;
            bgOpStatusEl.style.display = 'inline-flex';
            return;
        }
        bgOpStatusEl.style.display = 'none';
    }

    function pollBgOpPregen() {
        if (_bgOpPregenTimer) return;
        if (typeof WailsBridge === 'undefined' || !WailsBridge.isWails()) return;
        _bgOpPregenTimer = setTimeout(async () => {
            _bgOpPregenTimer = null;
            try {
                _bgOpPregenStatus = await WailsBridge.getPreGenStatus();
            } catch (e) {
                _bgOpPregenStatus = null;
            }
            updateBgOpStatus();
            if (_bgOpPregenStatus && (_bgOpPregenStatus.running || _bgOpPregenStatus.autoRunning)) pollBgOpPregen();
        }, 1000);
    }

    function updateImageCount() {
        const displayImages = isFilteringActive ? filteredImages : images;
        // ★ 只更新数字部分，单位"张图片/images"保留为带 data-i18n 的 <span>（由 i18n.scanDOM 管理），
        //   否则用 textContent 整体覆盖会把单位 span 干碎，切语言时单位文字不会再翻译。
        const numEl = imageCountEl ? imageCountEl.querySelector('#imageCountNum') : null;
        if (numEl) {
            numEl.textContent = String(displayImages.length);
        } else if (imageCountEl) {
            const label = I18n.t('toolbar.image_count');
            imageCountEl.textContent = `${displayImages.length} ${label}`;
        }
        _updateEndIndicator(displayImages);
    }

    // ★ "已到底"指示器：文件夹视图下 offset 追平 total 且无扫描进行时，
    //   在网格末尾显示"已加载全部 N 张图片"。状态集中在 updateImageCount
    //   （所有分页/过滤路径都会调用它）里判定，避免多处手动维护显隐。
    function _updateEndIndicator(displayImages) {
        if (!endIndicator) return;
        const show = !!(currentFolderFilter &&
            folderLoadTotal > 0 &&
            folderLoadOffset >= folderLoadTotal &&
            !_scanActiveFor(currentFolderFilter) &&
            !isLoadingMoreFolder &&
            (!displayImages || displayImages.length > 0));
        if (!show) {
            endIndicator.style.display = 'none';
            return;
        }
        console.warn(`[分页诊断] 已到底指示器显示: offset=${folderLoadOffset} total=${folderLoadTotal} loaded=${displayImages ? displayImages.length : '?'} folder=${currentFolderFilter}`);
        const t = (typeof I18n !== 'undefined' ? I18n.t : (s) => s);
        const n = displayImages ? displayImages.length : folderLoadTotal;
        const span = endIndicator.querySelector('span');
        if (span) span.textContent = t('gallery.end_of_gallery').replace('{n}', n);
        endIndicator.style.display = 'flex';
    }

    // ==================== 按需解析元数据 ====================

    /**
     * 按需解析单张图片的元数据
     * 当用户点击图片时调用，避免批量导入时全部解析
     * @param {Object} imgData - 图片数据对象
     * @returns {Promise<Object|null>} 解析后的元数据，或 null
     */
    async function resolveMetadataOnDemand(imgData) {
        // 如果已有元数据，直接返回
        if (imgData.metadata) {
            console.log('[Gallery] resolveMetadataOnDemand: 已有元数据，直接返回', imgData.name);
            return imgData.metadata;
        }

        const ext = (imgData.name || '').split('.').pop().toLowerCase();
        if (!['png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm', 'mkv', 'mp3'].includes(ext)) {
            console.log('[Gallery] resolveMetadataOnDemand: 不支持的文件格式', ext, imgData.name);
            return null;
        }

        console.log('[Gallery] resolveMetadataOnDemand: 开始解析', imgData.name, 'url:', imgData.url, '_fromServer:', imgData._fromServer, 'hasFile:', !!imgData.file);

        // 检查 MetadataParser 是否可用
        if (typeof MetadataParser === 'undefined') {
            console.warn('[Gallery] resolveMetadataOnDemand: MetadataParser 不可用');
            return null;
        }

        try {
            let meta;
            
            if (imgData.file) {
                // 浏览器环境：有 File 对象，直接解析
                console.log('[Gallery] resolveMetadataOnDemand: 使用 File 对象解析', imgData.name);
                meta = await MetadataParser.parseFile(imgData.file);
            } else if (imgData._fromServer) {
                // ★ 服务器图片来源：Wails 桌面端走 Go 本地解析，手机/浏览器端走 LAN 接口
                if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
                    // Wails 环境：用 Go 端 ParseMetadata 本地读取（只读头部元数据，不下载全图）
                    console.log('[Gallery] resolveMetadataOnDemand: 通过 Go ParseMetadata 本地解析, path:', imgData.path);
                    try {
                        meta = await WailsBridge.parseMetadata(imgData.path);
                        if (meta && (meta.prompt || Object.keys(meta.params || {}).length > 0 || Object.keys(meta.raw || {}).length > 0)) {
                            console.log('[Gallery] resolveMetadataOnDemand: Go 解析成功, prompt:', (meta.prompt || '').substring(0, 50));
                        } else {
                            meta = null;
                        }
                    } catch (e) {
                        console.warn('[Gallery] Go ParseMetadata 失败:', e.message);
                    }
                } else {
                    // ★ 浏览器/局域网模式：通过 LAN 服务的 /api/metadata 接口解析（Go 端本地读文件头部）
                    console.log('[Gallery] resolveMetadataOnDemand: 通过 /api/metadata 解析, path:', imgData.path);
                    try {
                        const resp = await fetch('/api/metadata?path=' + encodeURIComponent(imgData.path));
                        if (resp.ok) {
                            const m = await resp.json();
                            if (m && m.success !== false && (m.prompt || Object.keys(m.params || {}).length > 0 || Object.keys(m.raw || {}).length > 0)) {
                                meta = m;
                            } else {
                                meta = null;
                            }
                        }
                    } catch (e) {
                        console.warn('[Gallery] /api/metadata 解析失败:', e.message);
                    }
                }
            } else {
                console.warn('[Gallery] resolveMetadataOnDemand: 无法获取图片数据', 'url:', imgData.url, '_fromServer:', imgData._fromServer, 'file:', !!imgData.file);
                return null;
            }

            imgData.metadata = meta;
            return meta;
        } catch (err) {
            console.warn('[Gallery] 按需解析元数据失败:', imgData.name, err);
            return null;
        }
    }

    // ==================== 重命名文件夹（虚拟重命名） ====================

    /**
     * 重命名已导入的根文件夹（仅修改显示名称，不影响实际文件路径）
     * @param {string} rootId - 根文件夹的唯一 ID
     * @param {string} newDisplayName - 新的显示名称
     * @returns {boolean} 是否成功
     */
    async function renameImportedRoot(rootId, newDisplayName) {
        // ★ 修复问题一：规范化 rootId 进行匹配，兼容斜杠风格不一致
        const normalizedRootId = (rootId || '').replace(/\\/g, '/');
        let root = importedRoots.find(r => {
            const rId = (r.rootId || '').replace(/\\/g, '/');
            const rPath = (r.path || '').replace(/\\/g, '/');
            return rId === normalizedRootId || rPath === normalizedRootId;
        });
        
        // ★ 修复问题一：如果 importedRoots 中找不到，自动创建条目
        // 这种情况发生在后端注册的文件夹（真实路径）尚未在 importedRoots 中注册时
        if (!root) {
            const folderName = rootId.split(/[\\/]/).pop() || rootId;
            root = {
                rootId: rootId,
                path: rootId,
                name: folderName,
                handleName: folderName,
                displayName: folderName
            };
            importedRoots.push(root);
            console.log('[Gallery] 自动创建 importedRoot 条目:', rootId);
        }
        
        const name = (newDisplayName || '').trim();
        if (!name) return false;
        
        // 更新 importedRoots 中的显示名称
        root.displayName = name;
        
        // 更新所有属于该根目录的图片的 displayName
        // ★ 修复问题一：同时匹配 rootId 和 rootPath，兼容不同来源的图片
        for (const img of images) {
            const imgRootId = (img.rootId || '').replace(/\\/g, '/');
            const imgRootPath = (img.rootPath || '').replace(/\\/g, '/');
            if (imgRootId === normalizedRootId || imgRootPath === normalizedRootId) {
                img.displayName = name;
            }
        }

        // ★ 修复问题二：await 持久化完成，避免 fire-and-forget 竞态导致刷新丢失
        try {
            await saveImportedRootsToServer();
            console.log('[Gallery] 重命名持久化成功:', rootId, '->', name);
        } catch (err) {
            console.error('[Gallery] 重命名持久化失败:', err.message);
            showToast(t('toast.rename_partial_save'), 'warning');
        }

        // ★ 通知外部刷新文件夹树（侧边栏）
        if (onFolderTreeChange) {
            onFolderTreeChange();
        }
        
        return true;
    }

    /**
     * 获取所有已导入的根目录信息
     * @returns {Array<{rootId: string, name: string, displayName: string, imageCount: number}>}
     */
    function getImportedRoots() {
        return importedRoots.map(r => ({
            rootId: r.rootId,
            name: r.name,
            displayName: r.displayName || r.name,
            addedAt: r.addedAt || '',
            imageCount: images.filter(img => img.rootId === r.rootId).length
        }));
    }

    /**
     * 手动添加一个 importedRoot 记录并持久化到后端
     * 用于通过输入路径导入文件夹时，添加导航栏记录
     * @param {Object} rootInfo - { rootId, path, name, handleName, displayName }
     */
    function addImportedRoot(rootInfo) {
        if (!rootInfo || !rootInfo.rootId) return;
        if (importedRoots.some(r => r.rootId === rootInfo.rootId)) return;
        console.log('[删除诊断] addImportedRoot: rootId=', rootInfo.rootId, ' path=', rootInfo.path || rootInfo.rootId, ' 当前 importedRoots=', importedRoots.map(r => r.rootId));

        importedRoots.push({
            rootId: rootInfo.rootId,
            path: rootInfo.path || rootInfo.rootId,
            name: rootInfo.name,
            handleName: rootInfo.handleName || rootInfo.name,
            displayName: rootInfo.displayName || rootInfo.name
        });
        // 注意：不在此处持久化，由调用者（如 openSystemFolderPicker）在 RPC 成功后负责
    }

    // ==================== 跨浏览器持久化：保存/恢复导入的文件夹信息 ====================

    /**
     * 将当前已导入的根目录信息保存到后端 settings.json
     * 这样更换浏览器后，导航栏仍能看到已导入的文件夹列表
     * 现在使用 markDirty 机制自动保存，不再需要手动 await
     */
    async function saveImportedRootsToServer() {
        // ★ 修复：启动时 importedRoots 尚未从后端恢复前不保存。
        //   否则会把不完整的列表全量提交给后端（配合旧版 SaveRootsWithMeta 的全量替换，
        //   会误删已注册文件夹——表现为"导入后重启文件夹消失"）。
        if (!importedRootsLoaded) {
            console.log('[Gallery] importedRoots 尚未加载完成，跳过本次保存');
            return;
        }
        try {
            const rootsData = importedRoots.map(r => ({
                path: r.rootId,
                name: r.name || '',
                displayName: r.displayName || r.name || '',
                folderType: r.folderType || '',
                handleName: r.handleName || '',
                addedAt: r.addedAt || new Date().toISOString()
            }));
            console.log('[删除诊断] saveImportedRootsToServer 发送: paths=', rootsData.map(r => r.path), ' count=', rootsData.length, ' loadFlag=', importedRootsLoaded);
            if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
                const result = await WailsBridge.saveRootsWithMeta(rootsData);
                if (result && result.success) {
                    console.log(`[Gallery] 已保存 ${rootsData.length} 个导入文件夹信息到 SQLite`);
                }
            }
        } catch (err) {
            console.warn('[Gallery] 保存导入文件夹信息失败:', err.message);
        }
    }

    /**
     * 从后端 settings.json 加载已保存的导入文件夹信息
     * 在 App 初始化时调用，用于恢复导航栏显示
     *
     * ★ 所有数据只从 user 文件夹中的 user-data.json 加载，
     *    不依赖任何浏览器缓存（IndexedDB/localStorage）
     *    
     * ★ 只恢复那些 images 数组中还有对应图片的文件夹，
     *    如果文件夹已被删除（images 中无对应图片），则不恢复。
     * @returns {Promise<Array>} 恢复的根目录信息数组
     */
    async function loadImportedRootsFromServer() {
        try {
            if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
                const roots = await WailsBridge.getImportedRoots();
                if (Array.isArray(roots) && roots.length > 0) {
                    let addedCount = 0;
                    for (const r of roots) {
                        const rootId = r.path || r.Path;
                        if (!importedRoots.some(existing => existing.rootId === rootId)) {
                            importedRoots.push({
                                rootId: rootId,
                                path: rootId,
                                name: r.name || r.Name || '',
                                handleName: r.handleName || r.HandleName || '',
                                displayName: r.displayName || r.DisplayName || r.name || r.Name || '',
                                folderType: r.folderType || r.FolderType || '',
                                addedAt: r.addedAt || r.AddedAt || ''
                            });
                            addedCount++;
                        }
                    }
                    if (addedCount > 0) {
                        console.log(`[Gallery] 从 SQLite 恢复了 ${addedCount} 个导入文件夹信息`);
                    }
                    importedRootsLoaded = true;
                    return roots;
                }
            }

            // fallback: 从 settings 加载
            let registeredRoots = [];
            try {
                registeredRoots = await Storage.getRegisteredRoots();
            } catch (err) {
                console.warn('[Gallery] 获取 registeredRoots 失败:', err.message);
            }
            const saved = await Storage.getSetting('importedRoots', []);
            if (Array.isArray(saved) && saved.length > 0) {
                const registeredSet = new Set((registeredRoots || []).map(r =>
                    r.replace(/\\/g, '/').toLowerCase()
                ));
                let addedCount = 0;
                for (const root of saved) {
                    const normalizedRootId = (root.rootId || '').replace(/\\/g, '/').toLowerCase();
                    const normalizedPath = (root.path || '').replace(/\\/g, '/').toLowerCase();
                    const isServerRegistered = registeredSet.has(normalizedRootId) || registeredSet.has(normalizedPath);
                    if (isServerRegistered) {
                        if (!importedRoots.some(r => r.rootId === root.rootId)) {
                            importedRoots.push({
                                rootId: root.rootId,
                                path: root.path || root.rootId,
                                name: root.name,
                                handleName: root.name,
                                displayName: root.displayName || root.name
                            });
                            addedCount++;
                        }
                    }
                }
                for (const goRoot of (registeredRoots || [])) {
                    const normGoRoot = goRoot.replace(/\\/g, '/');
                    if (!importedRoots.some(r => (r.rootId || '').replace(/\\/g, '/') === normGoRoot)) {
                        const name = goRoot.split(/[\\/]/).pop();
                        importedRoots.push({
                            rootId: goRoot, path: goRoot, name: name,
                            handleName: name, displayName: name
                        });
                        addedCount++;
                    }
                }
                if (addedCount > 0) {
                    console.log(`[Gallery] 从后端恢复了 ${addedCount} 个导入文件夹信息`);
                }
                importedRootsLoaded = true;
                return saved;
            }
        } catch (err) {
            console.warn('[Gallery] 从后端加载导入文件夹信息:', err.message);
        }
        importedRootsLoaded = true;
        return [];
    }

    // ★ 数据目录热切换后调用（RestartWithNewPaths 成功后）：
    //   以服务器当前注册列表【整体替换】内存 importedRoots。
    //   loadImportedRootsFromServer 只做"增量合并"，旧目录的根会残留
    //   → 表现为切换后导航栏仍显示旧文件夹、新文件夹迟迟不出现
    async function resyncImportedRootsFromServer() {
        try {
            if (typeof WailsBridge !== 'undefined' && WailsBridge.isWails()) {
                const roots = await WailsBridge.getImportedRoots();
                const newList = (Array.isArray(roots) ? roots : []).map(r => {
                    const rootId = r.path || r.Path;
                    return {
                        rootId: rootId,
                        path: rootId,
                        name: r.name || r.Name || '',
                        handleName: r.handleName || r.HandleName || '',
                        displayName: r.displayName || r.DisplayName || r.name || r.Name || '',
                        folderType: r.folderType || r.FolderType || '',
                        addedAt: r.addedAt || r.AddedAt || ''
                    };
                });
                importedRoots.length = 0;
                for (const item of newList) importedRoots.push(item);
                importedRootsLoaded = true;
                console.log('[Gallery] 热切换后重同步 importedRoots:', importedRoots.length, '个根');
                return importedRoots;
            }
        } catch (err) {
            console.warn('[Gallery] 重同步 importedRoots 失败:', err.message);
        }
        return null;
    }

    // ==================== 搜索结果显示 ====================
    /**
     * 生成搜索命中片段 HTML：定位第一个命中词，截取前后 ±40 字符并高亮
     * @param {string} text - 提示词原文
     * @param {string[]} keywords - 命中词列表
     * @returns {string} 转义并高亮后的 HTML 片段，无命中时返回空串
     */
    function buildSearchSnippet(text, keywords) {
        if (!text || !keywords || keywords.length === 0) return '';
        let idx = -1;
        let kwLen = 0;
        const lower = text.toLowerCase();
        for (const kw of keywords) {
            if (!kw) continue;
            const i = lower.indexOf(kw.toLowerCase());
            if (i >= 0 && (idx === -1 || i < idx)) {
                idx = i;
                kwLen = kw.length;
            }
        }
        if (idx < 0) return '';
        const start = Math.max(0, idx - 40);
        const end = Math.min(text.length, idx + kwLen + 40);
        let snippet = text.slice(start, end);
        if (start > 0) snippet = '…' + snippet;
        if (end < text.length) snippet = snippet + '…';

        // 转义后高亮
        const div = document.createElement('div');
        div.textContent = snippet;
        let html = div.innerHTML;
        for (const kw of keywords) {
            if (!kw) continue;
            const d = document.createElement('div');
            d.textContent = kw;
            const esc = d.innerHTML;
            if (!esc) continue;
            try {
                html = html.replace(new RegExp('(' + esc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi'),
                    '<mark class="search-highlight">$1</mark>');
            } catch (e) { /* 非法正则忽略 */ }
        }
        return html;
    }

    /**
     * 显示搜索结果（由 SearchModule 调用）
     * @param {Array} galleryImages - 已转换为 Gallery 格式的图片数组
     * @param {string} query - 搜索关键词
     * @param {number} total - 搜索结果总数
     * @param {boolean} append - 是否追加（加载更多）
     */
    async function displaySearchResults(galleryImages, query, total, append) {
        if (!append) { favViewReturnState = null; tagViewFavOnly = false; } // 进入搜索作废快照
        const isWails = typeof WailsBridge !== 'undefined' && WailsBridge.isWails();

        // 确保 cachedHttpBaseURL 已获取（搜索可能在浏览文件夹之前触发）
        await ensureBaseURLs();

        // 为搜索结果设置 URL
        for (const img of galleryImages) {
            if (isWails && cachedHttpBaseURL) {
                img.url = (cachedImageBaseURL || cachedHttpBaseURL) + '/image/' + img.id;
                img.thumbnailUrl = makeThumbURL(img.id, img.lastModified);
                img._loaded = true;
            } else if (img.url && img.thumbnailUrl) {
                img._loaded = true;
            }
        }

        if (!append) {
            // 首次搜索：清空旧结果
            searchResults = [];
            isSearchMode = true;
            searchQuery = query;
            searchTotalCount = total;
            isFilteringActive = true;
            currentFolderFilter = null;

            // 取消之前的渐进渲染
            cancelProgressiveRender();
            abortFolderSwitch();

            searchResults = galleryImages;
            filteredImages = searchResults;

            galleryScroll.scrollTop = 0;
            scrollTop = 0;
            renderedRange = { start: -1, end: -1 };

            sortImages();
            if (currentLayout === 'masonry') {
                renderMasonry(searchResults);
            } else if (currentLayout === 'pinterest') {
                renderPinterest(searchResults);
            } else if (currentLayout === 'list') {
                renderList(searchResults);
            } else {
                render();
            }
        } else {
            // 追加模式：增量渲染，只添加新卡片而不是重建整个 DOM
            // 不重新排序，保持已有图片位置不变，新图片追加到末尾
            searchResults = searchResults.concat(galleryImages);
            filteredImages = searchResults;

            // 只渲染新增的图片卡片，追加到现有网格
            appendImageCards(galleryImages);
            updateImageCount();
        }
    }

    /**
     * 增量追加图片卡片（搜索结果加载更多时使用）
     * 虚拟滚动模式下只需失效渲染范围后重新渲染
     * @param {Array} newImages - 要追加的新图片数组
     */
    function appendImageCards(newImages) {
        if (!newImages || newImages.length === 0) return;

        if (currentLayout === 'masonry') {
            // ★ 追加前重算整体布局，更新容器高度，确保滚动条范围正确
            const allDisplayImages = isFilteringActive ? filteredImages : images;
            computeMasonryLayout(allDisplayImages);
            galleryGrid.style.height = masonryTotalHeight + 'px';
            galleryGrid.style.minHeight = '';

            // ★ 同步滚动帧守卫标记：computeMasonryLayout 递增了 masonryLayoutVersion，
            //   不同步的话下一个滚动帧守卫失效 → 每个分页批次后都全量重建整个窗口
            //   （数量超过 FOLDER_LOOKAHEAD 触发分页加载时表现为周期性掉帧）。
            //   新增图片只追加在末尾、不会移动旧卡片坐标，增量 diff 是安全的。
            if (masonryRenderedRange) {
                masonryRenderedRange.version = masonryLayoutVersion;
                masonryRenderedRange.firstId = masonryFirstId;
            }
            // 新进入渲染窗口的卡片交给增量 diff 补齐（不在窗口内的由后续滚动帧处理）
            updateVirtualScroll();
        } else if (currentLayout === 'pinterest') {
            // Pinterest：重算整体布局，更新容器高度
            const allDisplayImages = isFilteringActive ? filteredImages : images;
            computePinterestLayout(allDisplayImages);
            galleryGrid.style.height = pinterestTotalHeight + 'px';
            galleryGrid.style.minHeight = '';

            // ★ 同上：同步守卫标记，避免分页批次后下一帧全量重建
            if (pinterestRenderedRange) {
                pinterestRenderedRange.version = pinterestLayoutVersion;
                pinterestRenderedRange.firstId = pinterestFirstId;
            }
            updateVirtualScroll();
        } else if (currentLayout === 'list') {
            // 列表模式：两列，重算容器高度 + 同步守卫标记（同 masonry/pinterest）
            const allDisplayImages = isFilteringActive ? filteredImages : images;
            const gap = 8;
            const padding = 24;
            const containerW = Math.max(300, (galleryScroll ? galleryScroll.clientWidth : 800) - padding);
            const rowStep = getThumbSize() + gap;
            const totalRows = Math.ceil(allDisplayImages.length / 2);
            listTotalHeight = totalRows * rowStep;
            listLayoutVersion++;
            galleryGrid.style.height = listTotalHeight + 'px';
            galleryGrid.style.minHeight = '';

            if (listRenderedRange) {
                listRenderedRange.version = listLayoutVersion;
                listRenderedRange.firstId = listFirstId;
            }
            // 增量 diff 补齐新进入渲染窗口的卡片
            updateVirtualScroll();
        } else {
            // 网格模式：失效渲染范围后调用 renderGrid 全量重建虚拟滚动 DOM
            // 直接追加卡片会破坏虚拟滚动的 spacer 结构，导致滚动条失效
            renderedRange = { start: -1, end: -1 };
            _lastRenderScrollTop = scrollTop;
            const allDisplayImages = isFilteringActive ? filteredImages : images;
            renderGrid(allDisplayImages);
        }
    }

    /**
     * 清除搜索模式，恢复正常的文件夹浏览
     */
    function clearSearchResults() {
        isSearchMode = false;
        searchResults = [];
        searchTotalCount = 0;
        searchQuery = '';
        isFilteringActive = !!currentFolderFilter;
        applyCurrentFilter();
        sortImages();
        render();
    }

    // ==================== 公开 API ====================

    return {
        init,
        importFromFileList,
        importFromDirectoryPicker,
        loadImagesFromServer,         // ★ 从后端 API 加载图片列表
        mergeServerImages,            // ★ 将后端图片合并到全局 images 数组
        refreshRootFromServer,        // ★ 以"重新导入"方式刷新根目录
        refreshThumbGen,              // ★ 清缓存后刷新缩略图版本号
        makeThumbURL,                 // ★ 缩略图 URL 构造（侧边栏子文件夹预览复用同一方法）
        ensureBaseURLs,               // ★ 确保 http 基地址已初始化（侧边栏预览复用）
        retryFailedThumbs,            // ★ 缩略图补齐后自愈图廊里 "Load failed" 的卡片
        saveImportedRootsToServer,    // ★ 跨浏览器持久化保存
        loadImportedRootsFromServer,  // ★ 跨浏览器持久化恢复
        resyncImportedRootsFromServer, // ★ 数据目录热切换后：以服务器注册列表整体替换内存列表
        reloadImportedRoot,
        removeImportedRoot,
        renameImportedRoot,
        getImportedRoots,
        isImportedRootsLoaded: function() { return importedRootsLoaded; },
        addImportedRoot,              // ★ 手动添加 importedRoot 记录
        loadFromServer,
        loadAll,
        hasImages,
        getFolderTree,
        filterByFolder,
        filterByTag,
        filterByFavorites,
        clearFilters,
        render,
        refreshCurrentFilteredView,     // ★ 重新从 Storage 读取数据并刷新筛选视图
        refreshPromptCounts: async () => {
            if (!showPromptCount) return;
            promptCountMap = {};
            render();
        },
        getSelectedImages,
        selectPaths: (paths) => {
            selectedImages = new Set(paths || []);
            updateSelectionUI();
        },
        clearSelection,
        scrollToImage,
        revealImage,              // ★ 定位并滚动到指定图片（侧边栏预览点击追踪用）
        setActiveImage,
        batchAddTag,
        batchRemoveTag,
        batchToggleFavorite,
        batchRemoveFavorite,
        batchDelete,
        batchMove,
        batchCopy,
        setPendingFileOp,
        clearPendingFileOp,
        getPendingFileOp,
        confirmPendingFileOp,
        startBatchReverse,
        getImages: () => isFilteringActive ? filteredImages : images,
        triggerLoadMore: loadMoreFolderImages,
        hasMoreImages: () => folderLoadTotal > 0 ? folderLoadOffset < folderLoadTotal : false,
        getAllImages: () => images,
        getCurrentFolderFilter: () => currentFolderFilter,
        getCurrentTagFilter: () => currentTagFilter,
        isFilteringFavorites: () => currentFavoriteFilter,
        getCurrentFolder: () => {
            if (!currentFolderFilter) return null;
            const normalized = currentFolderFilter.replace(/\\/g, '/');
            for (const root of importedRoots) {
                const rootId = (root.rootId || '').replace(/\\/g, '/');
                if (normalized === rootId || normalized.startsWith(rootId + '/')) {
                    return {
                        path: currentFolderFilter,
                        name: root.name,
                        displayName: root.displayName || root.name
                    };
                }
            }
            return { path: currentFolderFilter, name: currentFolderFilter.split('/').pop(), displayName: currentFolderFilter.split('/').pop() };
        },
        // 增量刷新：返回当前浏览的文件夹路径和所属根目录
        getCurrentContext: () => {
            if (!currentFolderFilter) return null;
            const normalized = currentFolderFilter.replace(/\\/g, '/');
            for (const root of importedRoots) {
                const rootId = (root.rootId || root.path || '').replace(/\\/g, '/');
                if (normalized === rootId || normalized.startsWith(rootId + '/')) {
                    return { rootPath: root.rootId || root.path, folderPath: currentFolderFilter };
                }
            }
            return null;
        },
        getTagFilter: () => currentTagFilter,
        getFavoriteFilter: () => currentFavoriteFilter,
        // 增量应用刷新差异：移除删除的图片，追加新增的图片，然后重建可见区域
        applyFolderRefresh: (diff) => {
            // 构建临时 imageMap（从当前 images 数组），O(n) 仅执行一次
            imageMap.clear();
            for (const img of images) {
                imageMap.set(img.id, img);
            }

            // 移除已删除的图片 — O(removed.length)
            const removedSet = new Set(diff.removed);
            for (const id of diff.removed) {
                imageMap.delete(id);
            }

            // 追加新增的图片 — O(added.length)，转换为前端格式
            const isWails = typeof WailsBridge !== 'undefined' && WailsBridge.isWails();
            for (const safeImg of diff.added) {
                const imageURL = isWails ? ((cachedImageBaseURL || cachedHttpBaseURL) + '/image/' + safeImg.id) : safeImg.url;
                const thumbURL = isWails ? (makeThumbURL(safeImg.id, safeImg.lastModified)) : (safeImg.thumbUrl || safeImg.url);
                imageMap.set(safeImg.id, {
                    id: safeImg.id,
                    path: safeImg.path,
                    name: safeImg.name,
                    size: safeImg.size,
                    lastModified: safeImg.lastModified,
                    createdAt: safeImg.createdAt || 0,
                    folder: safeImg.folder,
                    rootPath: safeImg.rootPath,
                    rootId: safeImg.rootPath,
                    url: imageURL,
                    thumbnailUrl: thumbURL,
                    width: safeImg.width || 0,
                    height: safeImg.height || 0,
                    displayName: safeImg.rootPath ? safeImg.rootPath.split(/[\\/]/).pop() : '',
                    metadata: null,
                    file: null,
                    _loaded: true,
                    _fromServer: true,
                    isVideo: img.isVideo || false,
                    isAudio: img.isAudio || false
                });
            }

            // 同步 images 数组
            images = [...imageMap.values()];

            // 同步 filteredImages（当前处于文件夹过滤模式）
            if (isFilteringActive && currentFolderFilter) {
                const normFilter = currentFolderFilter.replace(/\\/g, '/');
                filteredImages = images.filter(img => {
                    if (!img._fromServer) return false;
                    const imgFolder = (img.folder || '').replace(/\\/g, '/');
                    const imgRoot = (img.rootPath || '').replace(/\\/g, '/');
                    const fullPath = imgFolder ? imgRoot + '/' + imgFolder : imgRoot;
                    return fullPath === normFilter || fullPath.startsWith(normFilter + '/');
                });
            }

            // 更新缓存元数据
            if (currentFolderFilter) {
                const normalized = currentFolderFilter.replace(/\\/g, '/');
                const folderImages = images.filter(img => {
                    if (!img._fromServer) return false;
                    const imgFolder = (img.folder || '').replace(/\\/g, '/');
                    const imgRoot = (img.rootPath || '').replace(/\\/g, '/');
                    const fullPath = imgFolder ? imgRoot + '/' + imgFolder : imgRoot;
                    return fullPath === normalized || fullPath.startsWith(normalized + '/');
                });
                folderCacheMeta[normalized] = { total: folderImages.length };
            }

            // 重置虚拟滚动范围，触发仅可见区域的 DOM 重建
            // render() 内部会调用 updateImageCount()
            renderedRange = { start: -1, end: -1 };
            render();
        },
        resolveMetadataOnDemand,
        // 渐进式渲染相关
        progressiveRender,
        cancelProgressiveRender,
        isProgressivelyRendering,
        // 按需加载
        lazyLoadFolder,
        // 编辑模式
        isEditMode: () => isEditMode,
        setEditMode: (enabled) => {
            isEditMode = enabled;
            if (!enabled) {
                clearSelection();
            }
            if (onEditModeChange) {
                onEditModeChange(enabled);
            }
        },
        toggleEditMode: () => {
            const newMode = !isEditMode;
            isEditMode = newMode;
            if (!newMode) {
                clearSelection();
            }
            if (onEditModeChange) {
                onEditModeChange(newMode);
            }
            return newMode;
        },
        // 搜索模式
        isSearchMode: () => isSearchMode,
        getSearchQuery: () => searchQuery,
        getSearchTotal: () => searchTotalCount,
        displaySearchResults,
        clearSearchResults,
        // 全量渲染当前搜索结果（"显示全部结果"按钮调用）
        renderAllSearchResults: () => {
            if (!isSearchMode || searchResults.length === 0) return;
            cancelProgressiveRender();
            if (currentLayout === 'masonry') {
                renderMasonry(searchResults);
            } else if (currentLayout === 'pinterest') {
                renderPinterest(searchResults);
            } else if (currentLayout === 'list') {
                renderList(searchResults);
            } else {
                renderGridFull(searchResults);
            }
        }
    };
})();
