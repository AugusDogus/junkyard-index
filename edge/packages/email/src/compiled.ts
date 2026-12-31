// Generated from src/primitives.tsx via `bun run --cwd packages/email compile`.
// Do not hand-edit this file; edit src/primitives.tsx and recompile.

export const shellTemplate = [
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html dir="ltr" lang="en"><head><meta content="text/html; charset=UTF-8" http-equiv="Content-Type"/><meta name="x-apple-disable-message-reformatting"/><meta name="color-scheme" content="light dark"/><meta name="supported-color-schemes" content="light dark"/><style>@media only screen and (max-width:480px){.ji-body>table>tbody>tr>td{padding:16px 8px!important}.ji-card{padding:24px 18px!important}.ji-fact-label{width:38%!important;font-size:13px!important}.ji-fact-value{font-size:13px!important}}@media (prefers-color-scheme:dark){body,.ji-body,.ji-body>table>tbody>tr>td{background-color:#0a0a0a!important}.ji-card{background-color:#141414!important;border-color:#262626!important}.ji-surface{background-color:#1c1c1c!important;border-color:#2e2e2e!important}.ji-box,.ji-card-item{background-color:#181818!important;border-color:#2e2e2e!important}.ji-placeholder{background-color:#262626!important;border-color:#363636!important;color:#a3a3a3!important}.ji-divider{border-bottom-color:#2e2e2e!important}.ji-heading{color:#fafafa!important}.ji-text{color:#d4d4d4!important}.ji-muted,.ji-footer{color:#a3a3a3!important}.ji-link{color:#f5f5f5!important}.ji-link-subtle{color:#a3a3a3!important}.ji-code{background-color:#262626!important;color:#fafafa!important}.ji-btn{background-color:#fafafa!important;color:#0a0a0a!important}.ji-callout-warn{background-color:#2b1709!important;border-color:#7c2d12!important}.ji-callout-warn-text{color:#fed7aa!important}.ji-hr{border-color:#2e2e2e!important;border-top-color:#2e2e2e!important}}</style></head><body class="ji-body" style="background-color:#f5f5f5;margin:0;padding:0"><div style="display:none;overflow:hidden;line-height:1px;opacity:0;max-height:0;max-width:0" data-skip-in-text="true">',
  '<div> ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿ ‌​‍‎‏﻿</div></div><table border="0" width="100%" cellPadding="0" cellSpacing="0" role="presentation" align="center"><tbody><tr><td style="background-color:#f5f5f5;font-family:-apple-system, BlinkMacSystemFont, &#x27;Segoe UI&#x27;, Helvetica, Arial, sans-serif;margin:0;padding:32px 12px"><table align="center" width="100%" class="ji-card" border="0" cellPadding="0" cellSpacing="0" role="presentation" style="max-width:520px;background-color:#ffffff;border:1px solid #ebebeb;border-radius:12px;padding:32px 28px"><tbody><tr style="width:100%"><td><table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" style="margin-bottom:28px"><tbody style="width:100%"><tr style="width:100%"><td data-id="__react-email-column" style="width:38px"><img alt="" height="28" src="https://junkyardindex.com/icon.png" style="display:block;outline:none;border:none;text-decoration:none;border-radius:6px" width="28"/></td><td data-id="__react-email-column"><a href="https://junkyardindex.com" class="ji-heading" style="color:#0a0a0a;text-decoration-line:none;font-size:16px;font-weight:600;text-decoration:none" target="_blank">Junkyard Index</a></td></tr></tbody></table><h1 class="ji-heading" style="font-size:24px;line-height:32px;font-weight:700;color:#0a0a0a;margin:0 0 16px;letter-spacing:-0.02em;word-break:break-word">',
  "</h1>",
  '<hr class="ji-hr" style="width:100%;border:none;border-top:1px solid #eaeaea;border-color:#ebebeb;margin:28px 0 16px"/>',
  "</td></tr></tbody></table></td></tr></tbody></table></body></html>",
] as const;

export const paragraphTemplate = [
  '<p class="ji-text" style="font-size:16px;line-height:26px;color:#262626;margin:0 0 16px;word-break:break-word;margin-top:0;margin-right:0;margin-bottom:16px;margin-left:0">',
  "</p>",
] as const;

export const paragraphLastTemplate = [
  '<p class="ji-text" style="font-size:16px;line-height:26px;color:#262626;margin:0;word-break:break-word;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">',
  "</p>",
] as const;

export const mutedLeftTemplate = [
  '<p class="ji-muted" style="font-size:13px;line-height:20px;color:#666666;margin:0 0 14px;text-align:left;font-style:normal;word-break:break-word;margin-top:0;margin-right:0;margin-bottom:14px;margin-left:0">',
  "</p>",
] as const;

export const mutedCenterTemplate = [
  '<p class="ji-muted" style="font-size:13px;line-height:20px;color:#666666;margin:8px 0 16px;text-align:center;font-style:normal;word-break:break-word;margin-top:8px;margin-right:0;margin-bottom:16px;margin-left:0">',
  "</p>",
] as const;

export const mutedCenterItalicTemplate = [
  '<p class="ji-muted" style="font-size:13px;line-height:20px;color:#666666;margin:8px 0 16px;text-align:center;font-style:italic;word-break:break-word;margin-top:8px;margin-right:0;margin-bottom:16px;margin-left:0">',
  "</p>",
] as const;

export const footerTemplate = [
  '<p class="ji-footer" style="font-size:12px;line-height:18px;color:#737373;margin:0;word-break:break-word;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">',
  "</p>",
] as const;

export const footerSpacedTemplate = [
  '<p class="ji-footer" style="font-size:12px;line-height:18px;color:#737373;margin:8px 0 0;word-break:break-word;margin-top:8px;margin-right:0;margin-bottom:0;margin-left:0">',
  "</p>",
] as const;

export const footerBreakAllTemplate = [
  '<p class="ji-footer" style="font-size:12px;line-height:18px;color:#737373;margin:8px 0 0;word-break:break-all;margin-top:8px;margin-right:0;margin-bottom:0;margin-left:0">',
  "</p>",
] as const;

export const factsBoxTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-box" style="border:1px solid #ebebeb;border-radius:8px;padding:2px 16px;margin:0 0 20px"><tbody><tr><td>',
  "</td></tr></tbody></table>",
] as const;

export const factRowTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-divider" style="border-bottom:1px solid #ebebeb"><tbody style="width:100%"><tr style="width:100%"><td class="ji-muted ji-fact-label" data-id="__react-email-column" style="padding:11px 10px 11px 0;font-size:14px;line-height:20px;color:#666666;width:38%;vertical-align:top">',
  '</td><td class="ji-heading ji-fact-value" data-id="__react-email-column" style="padding:11px 0;font-size:14px;line-height:20px;color:#0a0a0a;font-weight:600;text-align:right;vertical-align:top;word-break:break-word">',
  "</td></tr></tbody></table>",
] as const;

export const factRowLastTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation"><tbody style="width:100%"><tr style="width:100%"><td class="ji-muted ji-fact-label" data-id="__react-email-column" style="padding:11px 10px 11px 0;font-size:14px;line-height:20px;color:#666666;width:38%;vertical-align:top">',
  '</td><td class="ji-heading ji-fact-value" data-id="__react-email-column" style="padding:11px 0;font-size:14px;line-height:20px;color:#0a0a0a;font-weight:600;text-align:right;vertical-align:top;word-break:break-word">',
  "</td></tr></tbody></table>",
] as const;

export const warnCalloutTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-callout-warn" style="background-color:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:14px 16px;margin:0 0 20px"><tbody><tr><td><p class="ji-callout-warn-text" style="font-size:15px;line-height:23px;color:#7c2d12;margin:0;word-break:break-word;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">',
  "</p></td></tr></tbody></table>",
] as const;

export const neutralCalloutTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-surface" style="background-color:#fafafa;border:1px solid #ebebeb;border-radius:8px;padding:14px 16px;margin:0 0 20px"><tbody><tr><td><p class="ji-text" style="font-size:15px;line-height:23px;color:#262626;margin:0;white-space:normal;word-break:break-word;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">',
  "</p></td></tr></tbody></table>",
] as const;

export const neutralPreCalloutTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-surface" style="background-color:#fafafa;border:1px solid #ebebeb;border-radius:8px;padding:14px 16px;margin:0 0 20px"><tbody><tr><td><p class="ji-text" style="font-size:15px;line-height:23px;color:#262626;margin:0;white-space:pre-wrap;word-break:break-word;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">',
  "</p></td></tr></tbody></table>",
] as const;

export const neutralLabeledPreCalloutTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-surface" style="background-color:#fafafa;border:1px solid #ebebeb;border-radius:8px;padding:14px 16px;margin:0 0 20px"><tbody><tr><td><p class="ji-muted" style="font-size:12px;line-height:16px;font-weight:600;color:#666666;margin:0 0 6px;text-transform:uppercase;letter-spacing:0.04em;margin-top:0;margin-right:0;margin-bottom:6px;margin-left:0">',
  '</p><p class="ji-text" style="font-size:15px;line-height:23px;color:#262626;margin:0;white-space:pre-wrap;word-break:break-word;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">',
  "</p></td></tr></tbody></table>",
] as const;

export const buttonLeftTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" style="text-align:left;margin:20px 0 20px"><tbody><tr><td><a href="',
  '" class="ji-btn" style="line-height:20px;text-decoration:none;display:inline-block;max-width:100%;mso-padding-alt:0px;background-color:#0a0a0a;color:#ffffff;font-size:15px;font-weight:600;border-radius:8px;padding:12px 22px;padding-top:12px;padding-right:22px;padding-bottom:12px;padding-left:22px" target="_blank"><span><!--[if mso]><i style="mso-font-width:366.66666666666663%;mso-text-raise:18" hidden>&#8202;&#8202;&#8202;</i><![endif]--></span><span style="max-width:100%;display:inline-block;line-height:120%;mso-padding-alt:0px;mso-text-raise:9px">',
  '</span><span><!--[if mso]><i style="mso-font-width:366.66666666666663%" hidden>&#8202;&#8202;&#8202;&#8203;</i><![endif]--></span></a></td></tr></tbody></table>',
] as const;

export const buttonCenterTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" style="text-align:center;margin:18px 0 10px"><tbody><tr><td><a href="',
  '" class="ji-btn" style="line-height:20px;text-decoration:none;display:inline-block;max-width:100%;mso-padding-alt:0px;background-color:#0a0a0a;color:#ffffff;font-size:15px;font-weight:600;border-radius:8px;padding:12px 22px;padding-top:12px;padding-right:22px;padding-bottom:12px;padding-left:22px" target="_blank"><span><!--[if mso]><i style="mso-font-width:366.66666666666663%;mso-text-raise:18" hidden>&#8202;&#8202;&#8202;</i><![endif]--></span><span style="max-width:100%;display:inline-block;line-height:120%;mso-padding-alt:0px;mso-text-raise:9px">',
  '</span><span><!--[if mso]><i style="mso-font-width:366.66666666666663%" hidden>&#8202;&#8202;&#8202;&#8203;</i><![endif]--></span></a></td></tr></tbody></table>',
] as const;

export const searchHeaderTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-surface" style="background-color:#fafafa;border:1px solid #ebebeb;border-radius:8px;padding:12px 16px;margin:22px 0 12px"><tbody><tr><td><h2 class="ji-heading" style="font-size:16px;line-height:22px;font-weight:600;color:#0a0a0a;margin:0;word-break:break-word">',
  '</h2><p class="ji-muted" style="font-size:13px;line-height:19px;color:#666666;margin:3px 0 0;word-break:break-word;margin-top:3px;margin-right:0;margin-bottom:0;margin-left:0">',
  "</p></td></tr></tbody></table>",
] as const;

export const vehicleCardTemplate = [
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-card-item" style="border:1px solid #ebebeb;border-radius:8px;background-color:#ffffff;padding:12px;margin:0 0 10px"><tbody><tr><td><table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation"><tbody style="width:100%"><tr style="width:100%"><td data-id="__react-email-column" style="width:92px;vertical-align:top">',
  '</td><td data-id="__react-email-column" style="padding-left:12px;vertical-align:top">',
  "</td></tr></tbody></table></td></tr></tbody></table>",
] as const;

export const vehiclePhotoTemplate = [
  '<img alt="',
  '" height="63" src="',
  '" style="display:block;outline:none;border:none;text-decoration:none;border-radius:6px;object-fit:cover;background-color:#f0f0f0" width="84"/>',
] as const;

export const vehiclePhotoFallbackTemplate =
  '<table align="center" width="100%" border="0" cellPadding="0" cellSpacing="0" role="presentation" class="ji-placeholder" style="width:84px;height:63px;border-radius:6px;background-color:#f5f5f5;border:1px solid #ebebeb;text-align:center"><tbody><tr><td><p class="ji-muted" style="font-size:11px;line-height:61px;color:#737373;margin:0;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">No image</p></td></tr></tbody></table>';

export const vehicleTitleTemplate = [
  '<p class="ji-heading" style="font-size:15px;line-height:20px;font-weight:600;color:#0a0a0a;margin:0 0 3px;word-break:break-word;margin-top:0;margin-right:0;margin-bottom:3px;margin-left:0">',
  "</p>",
] as const;

export const vehicleYardTemplate = [
  '<p class="ji-text" style="font-size:13px;line-height:19px;font-weight:500;color:#262626;margin:0;word-break:break-word;margin-top:0;margin-bottom:0;margin-left:0;margin-right:0">',
  "</p>",
] as const;

export const vehicleMetaTemplate = [
  '<p class="ji-muted" style="font-size:12px;line-height:18px;color:#666666;margin:1px 0 0;word-break:break-word;margin-top:1px;margin-right:0;margin-bottom:0;margin-left:0">',
  "</p>",
] as const;

export const vehicleMetaSpacedTemplate = [
  '<p class="ji-muted" style="font-size:12px;line-height:18px;color:#666666;margin:4px 0 0;word-break:break-word;margin-top:4px;margin-right:0;margin-bottom:0;margin-left:0">',
  "</p>",
] as const;

export const vehicleCodeLineTemplate = [
  '<p class="ji-text" style="font-size:12px;line-height:18px;color:#262626;margin:4px 0 0;word-break:break-all;margin-top:4px;margin-right:0;margin-bottom:0;margin-left:0">',
  ' <code class="ji-code" style="font-family:ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;font-size:11px;background-color:#f5f5f5;color:#0a0a0a;padding:1px 5px;border-radius:4px">',
  "</code></p>",
] as const;

export const vehicleActionLinkTemplate = [
  '<p style="font-size:13px;line-height:19px;margin:6px 0 0;margin-top:6px;margin-right:0;margin-bottom:0;margin-left:0"><a href="',
  '" class="ji-link" style="color:#0a0a0a;text-decoration-line:none;text-decoration:underline;font-weight:500" target="_blank">',
  "</a></p>",
] as const;

export const inlineLinkTemplate = [
  '<a href="',
  '" class="ji-link" style="color:#0a0a0a;text-decoration-line:none;text-decoration:underline;font-weight:500" target="_blank">',
  "</a>",
] as const;

export const inlineSubtleLinkTemplate = [
  '<a href="',
  '" class="ji-link-subtle" style="color:#737373;text-decoration-line:none;text-decoration:underline;font-weight:400" target="_blank">',
  "</a>",
] as const;

export const inlineStrongTemplate = [
  '<strong class="ji-heading" style="font-weight:600;color:#0a0a0a">',
  "</strong>",
] as const;
