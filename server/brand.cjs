'use strict';
/**
 * 服务端品牌配置
 *
 * ⚠️ 与前端 `public/js/brand.js` 的 SHOW_DEEPSEEK_BRAND 必须保持一致：
 *    这里是 CJS、那边是 ESM，无法互相 import，改的时候两边一起改。
 *
 * 只影响「服务端自己产出的文字」（启动横幅、局域网口令页、自签证书 CN）。
 * 前端界面文案与图形另由 public/js/brand.js 控制。
 */

const SHOW_DEEPSEEK_BRAND = false;

const BRAND_SHORT = SHOW_DEEPSEEK_BRAND ? 'DeepSeek' : 'Mindwave';
const BRAND_FULL = SHOW_DEEPSEEK_BRAND ? 'Deepseek ChatBox' : 'Mindwave ChatBox';

/** 静态资源 URL 前缀：开启时指向原始品牌素材，关闭时指向仓库里的空白占位 */
const ASSET_URL_DIR = SHOW_DEEPSEEK_BRAND ? '/assets/brand-original' : '/assets';

module.exports = { SHOW_DEEPSEEK_BRAND, BRAND_SHORT, BRAND_FULL, ASSET_URL_DIR };
