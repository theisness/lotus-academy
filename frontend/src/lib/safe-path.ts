/**
 * 登录后要去的地址只收本站路径：/ 开头、第二个字符不是 / 或 \，不含反斜杠、空白和控制字符。
 * 别的一律回落到 fallback（防止把人带去别的网站）。
 */
export function safePath(v: string | null | undefined, fallback: string): string {
  return typeof v === 'string' && v.length <= 512 && /^\/(?![/\\])[\x21-\x5b\x5d-\x7e]*$/.test(v) ? v : fallback
}
