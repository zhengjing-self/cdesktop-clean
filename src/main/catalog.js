'use strict';

/**
 * 扫描目标清单。
 *
 * 设计约束：
 * 1. 每条目标都是「只读」统计对象，本工具不提供任何删除能力。
 * 2. quick=true 的目标进入快速扫描：以缓存、包管理器、浏览器数据、临时文件为主，
 *    数量可控，通常 20 秒内完成。
 * 3. quick=false 的目标属于粗粒度大类（整个 Program Files、Windows、用户目录等），
 *    仅在深度扫描（整盘树遍历）中出现，避免快速扫描退化为全盘扫描。
 * 4. 目标之间不构成父子嵌套，保证合计值可直接相加而不重复计数。
 */

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const ENV = process.env;
const HOME = os.homedir();
const LOCAL = ENV.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const ROAMING = ENV.APPDATA || path.join(HOME, 'AppData', 'Roaming');

// 路径一律来自环境变量：不同机器的系统盘符、安装目录、用户目录名称都可能不同，
// 硬编码 C:\ 在系统盘为其他盘符、或 Program Files 被改到别的盘时都会失效。
const SYSTEM_DRIVE = (ENV.SystemDrive || 'C:').replace(/[\\/]+$/, '');
const SYSTEM_ROOT = ENV.SystemRoot || `${SYSTEM_DRIVE}\\Windows`;
const PROGRAM_DATA = ENV.ProgramData || `${SYSTEM_DRIVE}\\ProgramData`;
const PROGRAM_FILES = ENV.ProgramFiles || `${SYSTEM_DRIVE}\\Program Files`;
const PROGRAM_FILES_X86 = ENV['ProgramFiles(x86)'] || `${SYSTEM_DRIVE}\\Program Files (x86)`;
const SYSTEM_DRIVE_ROOT = `${SYSTEM_DRIVE}\\`;

const join = (...parts) => path.win32.normalize(path.win32.join(...parts));

/**
 * 解析用户可见目录（文档、下载等）。
 * OneDrive「已知文件夹备份」会把文档重定向到 OneDrive 目录，
 * 此时用户目录下的 Documents 可能不存在或只是跳转点，
 * 遍历会因跳过重解析点而统计不到内容，因此按候选路径依次探测。
 */
const USER_FOLDER_ALIASES = {
  Documents: ['Documents', '文档'],
  Downloads: ['Downloads', '下载'],
  Desktop: ['Desktop', '桌面'],
  Pictures: ['Pictures', '图片'],
  Videos: ['Videos', '视频'],
};

function resolveUserFolder(name) {
  const aliases = USER_FOLDER_ALIASES[name] || [name];
  const bases = [HOME];
  try {
    // OneDrive 目录名可能带公司后缀（OneDrive - Contoso），按前缀枚举更稳妥
    for (const entry of fs.readdirSync(HOME, { withFileTypes: true })) {
      if (entry.isDirectory() && /^OneDrive/i.test(entry.name)) {
        bases.push(path.win32.join(HOME, entry.name));
      }
    }
  } catch {
    /* 用户目录不可读时退化为默认路径 */
  }
  for (const base of bases) {
    for (const alias of aliases) {
      const candidate = path.win32.join(base, alias);
      try {
        if (fs.statSync(candidate).isDirectory()) return candidate;
      } catch {
        /* 继续探测下一个候选 */
      }
    }
  }
  return path.win32.join(HOME, name);
}

/** 分类标识，用于界面分组与语义着色。 */
const CATEGORY = {
  TOOLCHAIN: 'toolchain',
  BROWSER: 'browser',
  APP_CACHE: 'app-cache',
  SYSTEM: 'system',
  TRASH: 'trash',
  DATA: 'data',
  LARGE_DIR: 'large-dir',
};

/**
 * 系统目录特征前缀。命中即标记为「系统目录」，界面以警示色提示，
 * 避免用户误判为可自由处理的缓存。
 */
const SYSTEM_PREFIXES = [
  join(SYSTEM_ROOT).toLowerCase(),
  join(PROGRAM_DATA).toLowerCase(),
  join(PROGRAM_FILES).toLowerCase(),
  join(PROGRAM_FILES_X86).toLowerCase(),
  join(PROGRAM_DATA).toLowerCase(),
  join(SYSTEM_DRIVE, '$Recycle.Bin').toLowerCase(),
  join(SYSTEM_DRIVE, 'Recovery').toLowerCase(),
  join(SYSTEM_DRIVE, 'Boot').toLowerCase(),
  join(SYSTEM_DRIVE, 'PerfLogs').toLowerCase(),
  join(SYSTEM_DRIVE, 'Windows.old').toLowerCase(),
  join(SYSTEM_DRIVE, 'System Volume Information').toLowerCase(),
];

const QUICK_TARGETS = [
  // ── 开发工具链 ────────────────────────────────────────────────
  {
    id: 'npm-cache',
    label: 'npm 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'npm-cache'),
    note: 'npm 包压缩包与索引缓存',
  },
  {
    id: 'npm-global',
    label: 'npm 全局模块',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(ROAMING, 'npm'),
    note: '全局安装的 npm 包与命令入口',
  },
  {
    id: 'pnpm-store',
    label: 'pnpm 存储',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'pnpm'),
    note: 'pnpm 内容寻址仓库，版本累积后占用显著',
  },
  {
    id: 'yarn-cache',
    label: 'Yarn 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'Yarn'),
    note: 'Yarn 包缓存与全局安装目录',
  },
  {
    id: 'maven-repo',
    label: 'Maven 本地仓库',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, '.m2'),
    note: 'Maven 依赖与插件制品',
  },
  {
    id: 'gradle-cache',
    label: 'Gradle 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, '.gradle'),
    note: 'Gradle 依赖缓存与构建产物',
  },
  {
    id: 'pip-cache',
    label: 'pip 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'pip'),
    note: 'Python wheel 与源码包缓存',
  },
  {
    id: 'uv-cache',
    label: 'uv 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'uv'),
    note: 'uv 包缓存与解释器缓存',
  },
  {
    id: 'poetry-cache',
    label: 'Poetry 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'pypoetry', 'Cache', 'artifacts'),
    note: 'Poetry 制品缓存（不含虚拟环境）',
  },
  {
    id: 'poetry-virtualenvs',
    label: 'Poetry 虚拟环境',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'pypoetry', 'Cache', 'virtualenvs'),
    note: 'Poetry 创建的虚拟环境，删除需重新安装依赖',
  },
  {
    id: 'anaconda-pkgs',
    label: 'Anaconda 包缓存',
    group: 'Python 发行版',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, 'anaconda3', 'pkgs'),
    note: 'conda 包解压缓存，通常是发行版中最大目录',
  },
  {
    id: 'anaconda-envs',
    label: 'Anaconda 环境',
    group: 'Python 发行版',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, 'anaconda3', 'envs'),
    note: '用户创建的 conda 虚拟环境',
  },
  {
    id: 'miniconda-pkgs',
    label: 'Miniconda 包缓存',
    group: 'Python 发行版',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, 'miniconda3', 'pkgs'),
    note: 'conda 包解压缓存',
  },
  {
    id: 'miniforge-pkgs',
    label: 'Miniforge 包缓存',
    group: 'Python 发行版',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, 'miniforge3', 'pkgs'),
    note: 'conda 包解压缓存',
  },
  {
    id: 'miniforge-envs',
    label: 'Miniforge 环境',
    group: 'Python 发行版',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, 'miniforge3', 'envs'),
    note: '用户创建的 conda 虚拟环境',
  },
  {
    id: 'conda-programdata-pkgs',
    label: 'Anaconda 包缓存（全局）',
    group: 'Python 发行版',
    category: CATEGORY.TOOLCHAIN,
    path: join(PROGRAM_DATA, 'Anaconda3', 'pkgs'),
    note: '系统级安装的 conda 包缓存',
  },
  {
    id: 'nuget-packages',
    label: 'NuGet 包缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, '.nuget', 'packages'),
    note: '.NET 依赖包缓存',
  },
  {
    id: 'cargo-registry',
    label: 'Cargo 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, '.cargo'),
    note: 'Rust 依赖与工具链缓存',
  },
  {
    id: 'go-mod-cache',
    label: 'Go 模块缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, 'go', 'pkg', 'mod'),
    note: 'Go module 下载缓存',
  },
  {
    id: 'docker-data',
    label: 'Docker 数据',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'Docker'),
    note: '镜像层、容器与卷数据',
  },
  {
    id: 'jetbrains-cache',
    label: 'JetBrains 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'JetBrains'),
    note: 'IDE 索引与本地历史',
  },
  {
    id: 'vscode-extensions',
    label: 'VS Code 扩展',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, '.vscode', 'extensions'),
    note: '已安装扩展及其依赖',
  },
  {
    id: 'vscode-data',
    label: 'VS Code 数据',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(ROAMING, 'Code'),
    note: '缓存、CachedData 与工作区存储',
  },
  {
    id: 'workbuddy-roaming',
    label: 'WorkBuddy 数据',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(ROAMING, 'WorkBuddy'),
    note: '应用配置与会话数据',
  },
  {
    id: 'workbuddy-local',
    label: 'WorkBuddy 缓存',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(LOCAL, 'WorkBuddy'),
    note: '渲染进程缓存与临时资源',
  },
  {
    id: 'workbuddy-home',
    label: 'WorkBuddy 工作区',
    group: '开发工具链',
    category: CATEGORY.TOOLCHAIN,
    path: join(HOME, '.workbuddy'),
    note: '插件、技能与本地索引',
  },

  // ── 浏览器 ────────────────────────────────────────────────────
  {
    id: 'chrome-user-data',
    label: 'Chrome 用户数据',
    group: '浏览器',
    category: CATEGORY.BROWSER,
    path: join(LOCAL, 'Google', 'Chrome', 'User Data'),
    note: '配置、缓存、Service Worker 与扩展',
  },
  {
    id: 'edge-user-data',
    label: 'Edge 用户数据',
    group: '浏览器',
    category: CATEGORY.BROWSER,
    path: join(LOCAL, 'Microsoft', 'Edge', 'User Data'),
    note: '配置、缓存与扩展',
  },
  {
    id: 'firefox-profiles',
    label: 'Firefox 配置文件',
    group: '浏览器',
    category: CATEGORY.BROWSER,
    path: join(ROAMING, 'Mozilla', 'Firefox', 'Profiles'),
    note: '配置、缓存与扩展',
  },
  {
    id: 'brave-user-data',
    label: 'Brave 用户数据',
    group: '浏览器',
    category: CATEGORY.BROWSER,
    path: join(LOCAL, 'BraveSoftware'),
    note: '配置与缓存',
  },
  {
    id: 'opera-user-data',
    label: 'Opera 用户数据',
    group: '浏览器',
    category: CATEGORY.BROWSER,
    path: join(ROAMING, 'Opera Software'),
    note: '配置与缓存',
  },
  {
    id: 'browser-360',
    label: '360 浏览器数据',
    group: '浏览器',
    category: CATEGORY.BROWSER,
    path: join(ROAMING, '360se6'),
    note: '配置、缓存与用户数据',
  },
  {
    id: 'browser-qq',
    label: 'QQ 浏览器数据',
    group: '浏览器',
    category: CATEGORY.BROWSER,
    path: join(LOCAL, 'Tencent', 'QQBrowser'),
    note: '配置与缓存',
  },

  // ── 应用缓存与临时文件 ────────────────────────────────────────
  {
    id: 'user-temp',
    label: '用户临时文件',
    group: '应用缓存',
    category: CATEGORY.APP_CACHE,
    path: join(LOCAL, 'Temp'),
    note: '应用解压、安装与运行期临时文件',
  },
  {
    id: 'windows-temp',
    label: '系统临时文件',
    group: '应用缓存',
    category: CATEGORY.APP_CACHE,
    path: join(SYSTEM_ROOT, 'Temp'),
    note: '服务与安装程序临时文件',
  },
  {
    id: 'inet-cache',
    label: 'IE / 系统网络缓存',
    group: '应用缓存',
    category: CATEGORY.APP_CACHE,
    path: join(LOCAL, 'Microsoft', 'Windows', 'INetCache'),
    note: 'WinINet 网络缓存',
  },
  {
    id: 'uwp-packages',
    label: 'UWP 应用数据',
    group: '应用缓存',
    category: CATEGORY.APP_CACHE,
    path: join(LOCAL, 'Packages'),
    note: '商店应用沙箱数据与本地缓存',
  },
  {
    id: 'crash-dumps',
    label: '崩溃转储',
    group: '应用缓存',
    category: CATEGORY.APP_CACHE,
    path: join(LOCAL, 'CrashDumps'),
    note: '应用崩溃时生成的转储文件',
  },
  {
    id: 'thumbnail-cache',
    label: '缩略图与图标缓存',
    group: '应用缓存',
    category: CATEGORY.APP_CACHE,
    path: join(LOCAL, 'Microsoft', 'Windows', 'Explorer'),
    note: '资源管理器缩略图数据库',
  },
  {
    id: 'user-programs',
    label: '按用户安装的应用',
    group: '应用缓存',
    category: CATEGORY.DATA,
    path: join(LOCAL, 'Programs'),
    note: '安装到用户目录的应用（VS Code、各类 Electron 工具等）',
  },
  {
    id: 'wer-user',
    label: '应用错误报告（用户）',
    group: '应用缓存',
    category: CATEGORY.APP_CACHE,
    path: join(LOCAL, 'Microsoft', 'Windows', 'WER'),
    note: '应用崩溃报告与转储',
  },
  {
    id: 'downloads',
    label: '下载文件夹',
    group: '用户数据',
    category: CATEGORY.DATA,
    path: resolveUserFolder('Downloads'),
    note: '浏览器与应用的默认下载位置',
  },
  {
    id: 'wechat-files',
    label: '微信文件',
    group: '应用缓存',
    category: CATEGORY.DATA,
    path: join(resolveUserFolder('Documents'), 'WeChat Files'),
    note: '聊天记录、图片与文件缓存',
  },
  {
    id: 'wechat-new-files',
    label: '微信文件（新版）',
    group: '应用缓存',
    category: CATEGORY.DATA,
    path: join(resolveUserFolder('Documents'), 'xwechat_files'),
    note: '微信 4.x 聊天数据与文件',
  },
  {
    id: 'qq-files',
    label: 'QQ 文件',
    group: '应用缓存',
    category: CATEGORY.DATA,
    path: join(resolveUserFolder('Documents'), 'Tencent Files'),
    note: '聊天记录与接收文件',
  },
  {
    id: 'steam-library',
    label: 'Steam 游戏库',
    group: '应用缓存',
    category: CATEGORY.DATA,
    path: join(PROGRAM_FILES_X86, 'Steam', 'steamapps'),
    note: '已安装游戏与创意工坊内容',
  },

  // ── 系统与更新 ────────────────────────────────────────────────
  // WinSxS 组件存储与 Windows.old 属于系统托管目录：
  // 前者以硬链接为主，统计值远大于实际占用，且条目数以十万计；
  // 后者仅在系统升级后短暂存在。二者只在深度扫描中呈现。
  {
    id: 'windows-update-download',
    label: 'Windows 更新下载',
    group: '系统与更新',
    category: CATEGORY.SYSTEM,
    path: join(SYSTEM_ROOT, 'SoftwareDistribution', 'Download'),
    note: '已下载的更新包，通常可安全清理',
  },
  {
    id: 'windows-installer',
    label: 'Windows Installer 缓存',
    group: '系统与更新',
    category: CATEGORY.SYSTEM,
    path: join(SYSTEM_ROOT, 'Installer'),
    note: 'MSI 安装缓存，清理会导致卸载与修复失败',
  },
  {
    id: 'windows-logs',
    label: '系统日志',
    group: '系统与更新',
    category: CATEGORY.SYSTEM,
    path: join(SYSTEM_ROOT, 'Logs'),
    note: '系统与服务日志',
  },
  {
    id: 'windows-systemtemp',
    label: '系统安装临时目录',
    group: '系统与更新',
    category: CATEGORY.SYSTEM,
    path: join(SYSTEM_ROOT, 'SystemTemp'),
    note: 'Windows 11 新增的服务与安装器临时目录',
  },
  {
    id: 'wer-system',
    label: '系统错误报告',
    group: '系统与更新',
    category: CATEGORY.SYSTEM,
    path: join(PROGRAM_DATA, 'Microsoft', 'Windows', 'WER'),
    note: '系统级崩溃报告与转储',
  },
  {
    id: 'delivery-optimization',
    label: '传递优化缓存',
    group: '系统与更新',
    category: CATEGORY.SYSTEM,
    path: join(SYSTEM_ROOT, 'ServiceProfiles', 'NetworkService', 'AppData', 'Local', 'Microsoft', 'Windows', 'DeliveryOptimization'),
    note: '更新分发缓存',
  },
  {
    id: 'package-cache',
    label: '安装包缓存',
    group: '系统与更新',
    category: CATEGORY.SYSTEM,
    path: join(PROGRAM_DATA, 'Package Cache'),
    note: 'Visual Studio 等安装器的安装包缓存',
  },
  {
    id: 'recycle-bin',
    label: '回收站',
    group: '系统与更新',
    category: CATEGORY.TRASH,
    path: join(SYSTEM_DRIVE, '$Recycle.Bin'),
    note: '已删除文件，按用户 SID 分目录存放',
  },
];

function normalize(p) {
  return path.win32.resolve(p).toLowerCase();
}

function isSystemPath(p) {
  const n = normalize(p);
  return SYSTEM_PREFIXES.some((prefix) => n === prefix || n.startsWith(prefix.endsWith('\\') ? prefix : prefix + '\\'));
}

function classify(p) {
  const n = normalize(p);
  if (n.startsWith(join(SYSTEM_ROOT).toLowerCase())) return 'windows';
  if (n.startsWith(join(SYSTEM_DRIVE, '$Recycle.Bin').toLowerCase())) return 'trash';
  if (n.startsWith(join(PROGRAM_FILES).toLowerCase())) return 'program-files';
  if (n.startsWith(join(PROGRAM_FILES_X86).toLowerCase())) return 'program-files';
  if (n.startsWith(join(PROGRAM_DATA).toLowerCase())) return 'programdata';
  if (n.startsWith(join(HOME).toLowerCase())) return 'user-profile';
  return 'other';
}

/**
 * 解析快速扫描目标，过滤不存在的路径。
 *
 * 使用异步 stat 并设超时：用户目录可能被重定向到网络位置或已断开的云盘，
 * 同步查询会阻塞主进程、拖住界面启动；超时后按「不存在」处理。
 */
const EXIST_CHECK_TIMEOUT_MS = 1200;

function statDirectory(fsModule, targetPath, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(false); }
    }, timeoutMs);
    fsModule.promises.stat(targetPath).then((stat) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(stat.isDirectory());
    }).catch(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function resolveQuickTargets(fsModule, timeoutMs = EXIST_CHECK_TIMEOUT_MS) {
  const seen = new Set();
  const unique = [];
  for (const target of QUICK_TARGETS) {
    const key = normalize(target.path);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(target);
  }

  const checks = await Promise.all(unique.map(async (target) => {
    const exists = await statDirectory(fsModule, target.path, timeoutMs);
    return exists ? { ...target, system: isSystemPath(target.path) } : null;
  }));

  return checks.filter(Boolean);
}

module.exports = {
  CATEGORY,
  QUICK_TARGETS,
  SYSTEM_PREFIXES,
  SYSTEM_DRIVE,
  SYSTEM_DRIVE_ROOT,
  HOME,
  isSystemPath,
  classify,
  normalize,
  resolveQuickTargets,
  resolveUserFolder,
};
