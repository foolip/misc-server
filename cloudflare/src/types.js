// Content types, by extension (lowercased). The same as marquee: Debian's
// nginx mime.types plus the types whatwg.conf adds. Anything else is
// application/octet-stream, and .js is always JavaScript.

import { extension } from './path.js';
const TYPES = {
  "application/atom+xml": ["atom"],
  "application/font-woff": ["woff"],
  "application/java-archive": ["ear", "jar", "war"],
  "application/json": ["json"],
  "application/mac-binhex40": ["hqx"],
  "application/msword": ["doc"],
  "application/pdf": ["pdf"],
  "application/postscript": ["ai", "eps", "ps"],
  "application/rss+xml": ["rss"],
  "application/rtf": ["rtf"],
  "application/vnd.apple.mpegurl": ["m3u8"],
  "application/vnd.google-earth.kml+xml": ["kml"],
  "application/vnd.google-earth.kmz": ["kmz"],
  "application/vnd.ms-excel": ["xls"],
  "application/vnd.ms-fontobject": ["eot"],
  "application/vnd.ms-powerpoint": ["ppt"],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["pptx"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
  "application/vnd.wap.wmlc": ["wmlc"],
  "application/x-7z-compressed": ["7z"],
  "application/x-cocoa": ["cco"],
  "application/x-gzip": ["gz", "tgz"],
  "application/x-java-archive-diff": ["jardiff"],
  "application/x-java-jnlp-file": ["jnlp"],
  "application/x-makeself": ["run"],
  "application/x-perl": ["pl", "pm"],
  "application/x-pilot": ["pdb", "prc"],
  "application/x-rar-compressed": ["rar"],
  "application/x-redhat-package-manager": ["rpm"],
  "application/x-sea": ["sea"],
  "application/x-shockwave-flash": ["swf"],
  "application/x-stuffit": ["sit"],
  "application/x-tcl": ["tcl", "tk"],
  "application/x-x509-ca-cert": ["crt", "der", "pem"],
  "application/x-xpinstall": ["xpi"],
  "application/xhtml+xml": ["xhtml"],
  "application/xspf+xml": ["xspf"],
  "application/zip": ["zip"],
  "audio/midi": ["kar", "mid", "midi"],
  "audio/mpeg": ["mp3"],
  "audio/ogg": ["ogg"],
  "audio/x-m4a": ["m4a"],
  "audio/x-realaudio": ["ra"],
  "font/ttf": ["ttf"],
  "font/woff2": ["woff2"],
  "image/gif": ["gif"],
  "image/jpeg": ["jpeg", "jpg"],
  "image/png": ["png"],
  "image/svg+xml": ["svg", "svgz"],
  "image/tiff": ["tif", "tiff"],
  "image/vnd.wap.wbmp": ["wbmp"],
  "image/webp": ["webp"],
  "image/x-icon": ["ico"],
  "image/x-jng": ["jng"],
  "image/x-ms-bmp": ["bmp"],
  "text/cache-manifest": ["appcache"],
  "text/css": ["css"],
  "text/html": ["htm", "html", "shtml"],
  "text/javascript": ["map"],
  "text/mathml": ["mml"],
  "text/plain": ["md", "sh", "txt"],
  "text/vnd.sun.j2me.app-descriptor": ["jad"],
  "text/vnd.wap.wml": ["wml"],
  "text/x-component": ["htc"],
  "text/xml": ["xml"],
  "video/3gpp": ["3gp", "3gpp"],
  "video/mp2t": ["ts"],
  "video/mp4": ["mp4"],
  "video/mpeg": ["mpeg", "mpg"],
  "video/ogg": ["ogv"],
  "video/quicktime": ["mov"],
  "video/webm": ["webm"],
  "video/x-flv": ["flv"],
  "video/x-m4v": ["m4v"],
  "video/x-mng": ["mng"],
  "video/x-ms-asf": ["asf", "asx"],
  "video/x-ms-wmv": ["wmv"],
  "video/x-msvideo": ["avi"],
};

const BY_EXTENSION = new Map(Object.entries(TYPES).flatMap(([type, extensions]) => extensions.map(e => [e, type])));

// Types that get "; charset=utf-8", as nginx's charset_types.
const CHARSET_TYPES = new Set(['text/html', 'text/xml', 'text/plain', 'text/vnd.wap.wml', 'application/javascript',
                               'application/rss+xml']);

// The Content-Type for a path.
export function contentType(path) {
  if (/\.js$/i.test(path)) return 'text/javascript; charset=utf-8';
  return withCharset(BY_EXTENSION.get(extension(path)) ?? 'application/octet-stream');
}

export function withCharset(type) {
  return CHARSET_TYPES.has(type) ? `${type}; charset=utf-8` : type;
}

// How long fonts and images may be cached, in seconds, as nginx's `expires`.
export function maxAge(type) {
  return /font|image\//.test(type) ? 604800 : null;
}
