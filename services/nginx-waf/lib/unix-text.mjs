/**
 * Normalize text uploaded to Linux hosts. Windows checkouts with core.autocrlf=true
 * otherwise ship CR bytes, which break shebangs (`python3\r`) and shell scripts.
 * Every nginx-waf uploadFile caller sends UTF-8 text, so this is safe as the default.
 * @param {unknown} content
 * @returns {string}
 */
export function toUnixText(content) {
  return String(content).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}
