/* 品牌配置
 *
 * ⚠️ 唯一的品牌开关就在这里：SHOW_DEEPSEEK_BRAND
 *
 *   false（默认，发布用）：界面不显示任何第三方品牌图形，名称用自有品牌
 *     - 位图素材 = 同分辨率全透明图片（/favicon.ico、/assets/*.png）
 *     - 矢量素材 = 等宽等高的空白占位（/assets/logo-wordmark.svg 等）
 *   true：恢复原来的 DeepSeek 素材与名称（原素材放在 /assets/brand-original/）
 *
 * 只用于本地对照 / 回归，不要用 true 的构建对外发布 —— 原素材属于第三方商标。
 */
export const SHOW_DEEPSEEK_BRAND = false;

/** 短名：出现在「给 X 发送消息」这类句子里的那一小段 */
export const BRAND_SHORT = SHOW_DEEPSEEK_BRAND ? 'DeepSeek' : 'Mindwave';

/** 完整名：窗口标题、关于页、导出文件头 */
export const BRAND_FULL = SHOW_DEEPSEEK_BRAND ? 'Deepseek ChatBox' : 'Mindwave ChatBox';

/** 素材目录：开启时指向原始品牌素材，关闭时指向仓库里的空白占位 */
export const BRAND_DIR = SHOW_DEEPSEEK_BRAND ? '/assets/brand-original' : '/assets';

/** 侧栏字标（143x23） */
export const wordmarkSrc = () => BRAND_DIR + '/logo-wordmark.svg';
/** 欢迎页图形（27x23） */
export const whaleSrc = () => BRAND_DIR + '/logo-whale.svg';
/** 应用图标 */
export const faviconIco = () => BRAND_DIR + '/favicon.ico';
export const faviconSvg = () => BRAND_DIR + '/favicon.svg';
export const appleTouchIcon = () => BRAND_DIR + '/icon-180.png';
/** 内置插件图标（服务端也按 id 拼路径，两边口径要一致） */
export const pluginIcon = (id) => BRAND_DIR + '/plugin-' + encodeURIComponent(id) + '.png';

/** 兼容旧引用：以前把鲸鱼 path 内联进 SVG，现在一律走外部文件 */
export const WHALE_PATHS = '';
