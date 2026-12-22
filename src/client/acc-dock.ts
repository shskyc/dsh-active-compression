// @ts-nocheck -- ported from the standalone context-dock client; runtime behavior is covered by browser and host fixtures.
/** ACC compression statistics + session checkpoint composer dock. */
import * as React from "react";
import { createPortal as reactCreatePortal } from "react-dom";

const NS = "contextDock";
const PRESSURE_KEY = "contextPressure";
const CHECKPOINT_ENDPOINT = "context-dock/api/checkpoint";
const CHECKPOINT_OPEN_ENDPOINT = "context-dock/api/open-checkpoint";
const ACC_BACKGROUND_MS = 10_000;
const CTX_RADIUS = 5.5;
const CTX_CIRCUMFERENCE = 2 * Math.PI * CTX_RADIUS;

const CSS = [
  "[data-ctx-dock-native]{display:none!important}",
  ":root{--ctx-positive:#4B9D6E;--ctx-positive-rgb:75,157,110}",
  "body[data-ds-dark-theme] .ctx-root,body[data-ds-dark-theme] .ctx-panel{--ctx-positive:#7ED2A9;--ctx-positive-rgb:126,210,169}",
  ".ctx-root{display:inline-flex;flex:none}",
  ".ctx-trigger{display:inline-flex;align-items:center;gap:6px;padding:1px 8px;border:none;background:transparent;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-tertiary,#8b93a7);cursor:pointer;font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-weight:inherit;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap}",
  ".ctx-trigger:hover,.ctx-trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(128,150,190,.14));color:var(--dsw-alias-label-secondary,#b7bfd0)}",
  ".ctx-trigger svg{flex:none}",
  ".ctx-track{fill:none;stroke:var(--dsw-alias-border-l3,rgba(140,155,185,.3));stroke-width:2px}",
  ".ctx-fill{fill:none;stroke:var(--ctx-positive,#4B9D6E);stroke-width:2px;stroke-linecap:round}",
  ".ctx-panel{--ctx-panel-font-size:13px;--ctx-panel-line-height:20px;position:fixed;z-index:1100;box-sizing:border-box;width:min(372px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow-x:hidden;overflow-y:auto;padding:12px 14px 9px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 8%,transparent);border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-specific-menu,#171b25);box-shadow:var(--dsw-elevation-prominent,0 16px 48px rgba(0,0,0,.42));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(18px));color:var(--dsw-alias-label-secondary,#b7bfd0);font-family:inherit;font-size:var(--ctx-panel-font-size);font-weight:400;line-height:var(--ctx-panel-line-height);cursor:default;scrollbar-width:thin}",
  ".ctx-panel *{box-sizing:border-box}",
  ".ctx-head{display:flex;align-items:center;gap:10px;margin-bottom:11px}",
  ".ctx-mark{display:flex;align-items:center;justify-content:center;width:34px;height:34px;flex:none;border-radius:11px;background:linear-gradient(145deg,rgba(var(--ctx-positive-rgb,75,157,110),.24),rgba(var(--ctx-positive-rgb,75,157,110),.07));border:1px solid rgba(var(--ctx-positive-rgb,75,157,110),.28);color:var(--ctx-positive,#4B9D6E)}",
  ".ctx-head-main{min-width:0;flex:1}",
  ".ctx-title-line{display:flex;align-items:center;gap:7px}",
  ".ctx-title{color:var(--dsw-alias-label-primary,#f0f3fa);font-family:inherit;font-size:inherit;font-weight:600;line-height:inherit}",
  ".ctx-conn{display:inline-flex;align-items:center;gap:4px;font-family:inherit;font-size:inherit;font-weight:400;line-height:inherit;padding:0 6px;border-radius:999px;white-space:nowrap}",
  ".ctx-conn::before{content:'';width:5px;height:5px;border-radius:50%;background:currentColor}",
  ".ctx-conn-ok{color:var(--ctx-positive,#4B9D6E);background:rgba(var(--ctx-positive-rgb,75,157,110),.11)}",
  ".ctx-conn-off{color:#98a1b3;background:rgba(140,150,170,.12)}",
  ".ctx-conn-loading{color:#7fb8e8;background:rgba(127,184,232,.12)}",
  ".ctx-sub{color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;line-height:inherit;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".ctx-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-tertiary,#8b93a7);cursor:pointer;padding:0}",
  ".ctx-iconbtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,150,190,.14));color:var(--dsw-alias-label-primary,#f0f3fa)}",
  ".ctx-iconbtn:disabled{opacity:.55;cursor:default}",
  ".ctx-spin{animation:ctx-spin .9s linear infinite}",
  "@keyframes ctx-spin{to{transform:rotate(360deg)}}",
  ".ctx-meter{position:relative;height:5px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,150,190,.16));overflow:hidden;margin:0 0 11px}",
  ".ctx-meter-fill{height:100%;min-width:0;border-radius:999px;background:linear-gradient(90deg,#3fa9e6,var(--ctx-positive,#4B9D6E));transition:width .22s ease}",
  ".ctx-meter-tick{position:absolute;top:0;bottom:0;width:1px;background:color-mix(in srgb,var(--dsw-specific-menu,#171b25) 72%,transparent)}",
  ".ctx-hero{position:relative;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 13px;border-radius:12px;background:linear-gradient(135deg,rgba(82,199,184,.15),rgba(82,199,184,.045));border:1px solid rgba(82,199,184,.2);margin-bottom:8px}",
  ".ctx-hero-label{display:block;color:var(--dsw-alias-label-secondary,#b7bfd0);font-family:inherit;font-size:inherit;line-height:inherit}",
  ".ctx-hero-value{display:flex;align-items:baseline;gap:4px;margin-top:2px;color:var(--ctx-positive,#4B9D6E);font-family:inherit;font-size:inherit;line-height:inherit;font-weight:600;letter-spacing:normal}",
  ".ctx-unit{font-family:inherit;font-size:11px;font-weight:400;line-height:inherit;letter-spacing:normal;color:var(--ctx-positive,#4B9D6E)}",
  ".ctx-hero-side{position:relative;text-align:right;flex:none;padding-left:11px;border-left:1px solid rgba(82,199,184,.16)}",
  ".ctx-count-line{display:flex;align-items:center;justify-content:flex-end;gap:4px}",
  ".ctx-force-badge{position:relative;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;padding:0;border:none;border-radius:50%;background:rgba(240,113,120,.15);color:#f2838b;font-family:inherit;font-size:11px;font-weight:700;line-height:16px;cursor:help}",
  ".ctx-force-tip{display:none;position:absolute;right:-2px;top:calc(100% + 8px);z-index:30;width:max-content;max-width:220px;padding:6px 9px;border-radius:8px;background:var(--dsw-specific-menu,#171c28);border:1px solid var(--dsw-alias-border-l3,rgba(140,155,185,.3));box-shadow:0 8px 24px rgba(0,0,0,.28);color:var(--dsw-alias-label-primary,#f0f3fa);font-family:inherit;font-size:12px;font-weight:400;line-height:18px;white-space:nowrap;text-align:left;pointer-events:none}",
  ".ctx-force-badge:hover .ctx-force-tip,.ctx-force-badge:focus-visible .ctx-force-tip{display:block}",
  ".ctx-hero-side b{display:block;color:var(--dsw-alias-label-primary,#f0f3fa);font-family:inherit;font-size:inherit;line-height:inherit;font-weight:600}",
  ".ctx-hero-side > span{display:block;color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;font-weight:400;line-height:inherit}",
  ".ctx-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-bottom:12px}",
  ".ctx-kpi{min-width:0;padding:7px 7px 6px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 4.5%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 5%,transparent)}",
  ".ctx-kpi-v{display:block;color:var(--dsw-alias-label-primary,#f0f3fa);font-family:inherit;font-size:inherit;line-height:inherit;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".ctx-kpi-l{display:block;color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;line-height:inherit;margin-top:1px;white-space:normal;overflow-wrap:anywhere}",
  ".ctx-kpi-v.is-strong{color:var(--dsw-alias-label-primary,#f0f3fa)}.ctx-kpi-v.is-forced{color:#f2838b}",
  ".ctx-sep{height:1px;margin:12px 0 10px;background:var(--dsw-alias-border-l2,rgba(140,155,185,.18))}",
  ".ctx-subhead{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:7px}",
  ".ctx-subtitle{color:var(--dsw-alias-label-primary,#f0f3fa);font-family:inherit;font-size:inherit;font-weight:600}",
  ".ctx-subtotal{color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit}",
  ".ctx-history{display:flex;flex-direction:column;gap:6px;max-height:412px;overflow-y:auto;scrollbar-width:thin;padding-right:1px}",
  ".ctx-entry{position:relative;padding:8px 9px 8px 11px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 3.5%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 5%,transparent)}",
  ".ctx-entry::before{content:'';position:absolute;left:0;top:9px;bottom:9px;width:2px;border-radius:2px;background:#5aaee8}",
  ".ctx-entry[data-method=strong]::before{background:#5aaee8}",
  ".ctx-entry[data-method=micro]::before{background:var(--ctx-positive,#4B9D6E)}",
  ".ctx-entry-top{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:3px}",
  ".ctx-tags{display:flex;align-items:center;gap:4px;flex-wrap:wrap}",
  ".ctx-tag{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:5px;font-family:inherit;font-size:inherit;line-height:inherit;font-weight:500;white-space:nowrap}",
  ".ctx-tag-normal{color:#79c3f5;background:rgba(90,174,232,.13)}",
  ".ctx-tag-strong{color:var(--dsw-alias-label-primary,#f0f3fa);background:color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 7%,transparent)}",
  ".ctx-tag-forced{color:#f68d96;background:rgba(240,113,120,.13)}",
  ".ctx-tag-micro{color:#4B9D6E;background:rgba(75,157,110,.11)}",
  "body[data-ds-dark-theme] .ctx-tag-micro{color:#7ED2A9}",
  ".ctx-tag-degraded{color:#c1a5ef;background:rgba(155,123,232,.13)}",
  ".ctx-tag-tomb{color:var(--dsw-alias-label-secondary,#b7bfd0);background:color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 7%,transparent)}",
  ".ctx-tomb{display:flex;align-items:center;gap:9px;padding:8px 10px;margin-bottom:10px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 9%,transparent);background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 6%,transparent),color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 2%,transparent))}",
  ".ctx-tomb-ico{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 7%,transparent);color:var(--dsw-alias-label-secondary,#b7bfd0)}",
  ".ctx-tomb-main{flex:1;min-width:0;display:flex;flex-direction:column}",
  ".ctx-tomb-main b{color:var(--dsw-alias-label-primary,#f0f3fa);font-family:inherit;font-weight:600;line-height:inherit}",
  ".ctx-tomb-main span{color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;line-height:inherit}",
  ".ctx-tomb-meta{display:flex;align-items:baseline;gap:4px 7px;flex-wrap:wrap;font-family:inherit;font-weight:400}",
  ".ctx-tomb-meta strong{color:var(--ctx-positive,#4B9D6E);font-family:inherit;font-weight:600}",
  ".ctx-tomb-save{flex:none;color:var(--ctx-positive,#4B9D6E);font-family:inherit;font-weight:600;white-space:nowrap}",
  ".ctx-time{color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;white-space:nowrap}",
  ".ctx-entry-main{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}",
  ".ctx-range-group{display:inline-flex;align-items:baseline;gap:6px;min-width:0}",
  ".ctx-measured{font-family:inherit;font-size:11px;font-weight:400;line-height:inherit;letter-spacing:normal;color:var(--ctx-positive,#4B9D6E);white-space:nowrap}",
  ".ctx-range{color:var(--dsw-alias-label-secondary,#b7bfd0);font-family:inherit;font-size:inherit;white-space:nowrap}",
  ".ctx-range b{color:var(--dsw-alias-label-primary,#f0f3fa);font-weight:600}",
  ".ctx-saved{color:var(--ctx-positive,#4B9D6E);font-family:inherit;font-size:inherit;font-weight:600;white-space:nowrap}",
  ".ctx-saved small{font-family:inherit;font-size:inherit;font-weight:inherit;color:var(--ctx-positive,#4B9D6E);margin-left:4px}",
  ".ctx-meta{display:flex;flex-wrap:wrap;gap:2px 8px;margin-top:4px;color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;line-height:inherit}",
  ".ctx-meta .is-good{color:var(--ctx-positive,#4B9D6E)}",
  ".ctx-meta-cache{margin-left:auto;white-space:nowrap}",
  ".ctx-empty{padding:15px 12px;border-radius:11px;text-align:center;background:color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 3%,transparent);border:1px dashed color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 11%,transparent);margin-bottom:2px}",
  ".ctx-empty-ico{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:9px;background:rgba(var(--ctx-positive-rgb,75,157,110),.1);color:var(--ctx-positive,#4B9D6E);margin-bottom:5px}",
  ".ctx-empty-title{color:var(--dsw-alias-label-primary,#f0f3fa);font-family:inherit;font-size:inherit;font-weight:600}",
  ".ctx-empty-text{color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;font-weight:400;line-height:inherit;margin:3px auto 0;max-width:280px}",
  ".ctx-md-status{display:inline-flex;align-items:center;gap:4px;font-family:inherit;font-size:inherit;font-weight:400;white-space:nowrap}",
  ".ctx-md-status::before{content:'';width:5px;height:5px;border-radius:50%;background:currentColor}",
  ".ctx-md-ok{color:var(--ctx-positive,#4B9D6E)}.ctx-md-warn{color:#efb260}.ctx-md-off{color:var(--dsw-alias-label-tertiary,#8b93a7)}.ctx-md-err{color:#f2838b}",
  ".ctx-md-loading{color:var(--dsw-alias-label-tertiary,#8b93a7)}",
  ".ctx-md-card{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 3.5%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 5%,transparent)}",
  ".ctx-md-card.is-warn{border-color:rgba(232,167,85,.23);background:rgba(232,167,85,.055)}",
  ".ctx-md-card.is-err{border-color:rgba(240,113,120,.22);background:rgba(240,113,120,.05)}",
  ".ctx-md-ico{display:flex;align-items:center;justify-content:center;width:34px;height:38px;flex:none;border-radius:7px;background:rgba(107,159,232,.13);border:1px solid rgba(107,159,232,.22);color:#86b5ee;font-family:inherit;font-size:inherit}",
  ".ctx-md-card.is-ok .ctx-md-ico{background:rgba(var(--ctx-positive-rgb,75,157,110),.1);border-color:rgba(var(--ctx-positive-rgb,75,157,110),.22);color:var(--ctx-positive,#4B9D6E)}",
  ".ctx-md-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:1px}",
  ".ctx-md-actions{display:flex;align-items:center;gap:6px;flex:none}",
  ".ctx-md-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border-radius:7px;border:1px solid var(--dsw-alias-border-l2,rgba(140,155,185,.2));background:color-mix(in srgb,var(--dsw-alias-label-primary,#f0f3fa) 4%,transparent);color:var(--dsw-alias-label-secondary,#b7bfd0);font-family:inherit;font-size:inherit;font-weight:400;line-height:inherit;cursor:pointer}",
  ".ctx-md-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,150,190,.14));color:var(--dsw-alias-label-primary,#f0f3fa)}",
  ".ctx-md-btn:focus-visible{outline:2px solid var(--dsw-alias-label-secondary,#b7bfd0);outline-offset:2px}",
  ".ctx-md-btn:disabled{opacity:.6;cursor:default}",
  ".ctx-md-line{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 7px}",
  ".ctx-md-size{color:var(--dsw-alias-label-primary,#f0f3fa);font-family:inherit;font-size:inherit;line-height:inherit;font-weight:600}",
  ".ctx-md-bytes,.ctx-md-when{color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;white-space:nowrap}",
  ".ctx-md-help{color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;font-weight:400;line-height:inherit;margin-top:1px}",
  ".ctx-banner{display:flex;align-items:center;gap:7px;margin-bottom:8px;padding:6px 8px;border-radius:8px;background:rgba(240,113,120,.08);color:#f19aa1;font-family:inherit;font-size:inherit;font-weight:400;line-height:inherit}",
  ".ctx-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:9px;color:var(--dsw-alias-label-tertiary,#8b93a7);font-family:inherit;font-size:inherit;font-weight:400;line-height:inherit}",
].join("\n");

const zh = {
  "ctx.trigger": "上下文压缩，已用 {percent}%",
  "ctx.triggerPlain": "上下文压缩",
  "ctx.title": "压缩数据",
  "ctx.subtitle": "主动上下文压缩 · 本会话",
  "ctx.connected": "已连接",
  "ctx.disconnected": "未连接",
  "ctx.loading": "读取中",
  "ctx.loadingTitle": "正在读取压缩记录",
  "ctx.loadingBody": "正在获取本会话的 ACC 统计与检查点信息，请稍候…",
  "ctx.mdLoadingHelp": "正在读取检查点信息…",
  "ctx.refresh": "刷新数据",
  "ctx.refreshing": "正在刷新…",
  "ctx.noContext": "上下文读数不可用",
  "ctx.contextLine": "上下文 {percent}% · ~{used} / {window}",
  "ctx.heroSaved": "累计估算净释放",
  "ctx.heroMeasured": "累计实测下降",
  "ctx.heroMixed": "累计释放（实测优先）",
  "ctx.savedEstimateHint": "ACC 估算净释放；实测下降见区间右侧",
  "ctx.forceTip": "其中强制压缩 {count} 次",
  "ctx.tagTomb": "墓碑 {count}",
  "ctx.tombTitle": "墓碑归档 {count} 条 · 无损可回取",
  "ctx.tombDetail": "原始 {raw} → 墓碑 {tomb}",
  "ctx.tombSave": "少占 {size}",
  "ctx.savedMeasuredHint": "按实测下降计算；有实测值时不显示估算",
  "ctx.rangeMeasuredHint": "压缩前与按实测下降折算的剩余量；不再显示估算的压缩后值",
  "ctx.unitToken": "tok",
  "ctx.heroCount": "压缩次数",
  "ctx.unitTimes": "次",
  "ctx.kpiNormal": "普通",
  "ctx.kpiStrong": "强力",
  "ctx.kpiForced": "强制",
  "ctx.kpiMicro": "小刀",
  "ctx.kpiSummary": "平均摘要",
  "ctx.historyTitle": "压缩记录",
  "ctx.historyMeta": "{count} 次 · 折叠 {blocks} 块",
  "ctx.emptyTitle": "尚无压缩记录",
  "ctx.emptyBody": "本会话发生首次压缩后，这里会显示净释放、摘要和缓存指标。",
  "ctx.unavailableTitle": "压缩服务未连接",
  "ctx.unavailableBody": "请确认 dsh-active-compression 已安装并接管当前预设。",
  "ctx.errorTitle": "数据暂时不可用",
  "ctx.errorBody": "无法读取压缩或检查点信息，请稍后重试。",
  "ctx.refreshFailed": "刷新失败：{message}",
  "ctx.retry": "重试",
  "ctx.methodNormal": "普通",
  "ctx.methodStrong": "强力",
  "ctx.methodMicro": "小刀",
  "ctx.tagForced": "强制",
  "ctx.tagDegraded": "降级",
  "ctx.metaFolded": "折叠 {n} 块",
  "ctx.metaKept": "保留 {n} 块",
  "ctx.metaSummary": "摘要 {tokens}",
  "ctx.metaFoldedLabel": "折叠",
  "ctx.metaKeptLabel": "保留",
  "ctx.metaSummaryLabel": "摘要",
  "ctx.unitBlock": "块",
  "ctx.metaDrop": "实测↓ {tokens}",
  "ctx.metaCache": "稳态缓存 {percent}",
  "ctx.metaFaults": "重读 {n}",
  "ctx.mdTitle": "Markdown 检查点",
  "ctx.mdWritten": "已落盘",
  "ctx.mdMissing": "未落盘",
  "ctx.mdEmpty": "空文件",
  "ctx.mdError": "读取失败",
  "ctx.mdMissingHelp": "压缩前应先写入本会话专属检查点",
  "ctx.mdEmptyHelp": "文件已创建，但尚未写入任何内容",
  "ctx.mdErrorHelp": "暂时无法读取检查点的文件元数据",
  "ctx.mdOpenHint": "用系统默认应用打开",
  "ctx.mdOpen": "直接打开",
  "ctx.mdOpenFolder": "打开文件夹",
  "ctx.mdFolderHint": "在文件资源管理器中显示检查点",
  "ctx.mdOpening": "正在打开…",
  "ctx.mdOpenFailed": "无法打开检查点：{message}",
  "ctx.mdBytes": "{n} 字节",
  "ctx.mdUpdated": "{when}更新",
  "ctx.footNote": "仅显示本会话 · 自动刷新 15s",
  "ctx.fetchedAt": "更新于 {time}",
  "ctx.justNow": "刚刚",
  "ctx.minutesAgo": "{n} 分钟前",
  "ctx.hoursAgo": "{n} 小时前",
  "ctx.daysAgo": "{n} 天前",
};

const en = {
  "ctx.trigger": "Context compression, {percent}% used",
  "ctx.triggerPlain": "Context compression",
  "ctx.title": "Compression data",
  "ctx.subtitle": "Active context compaction · this session",
  "ctx.connected": "Connected",
  "ctx.disconnected": "Offline",
  "ctx.loading": "Loading",
  "ctx.loadingTitle": "Loading compression records",
  "ctx.loadingBody": "Reading ACC statistics and checkpoint metadata for this session…",
  "ctx.mdLoadingHelp": "Reading checkpoint metadata…",
  "ctx.refresh": "Refresh data",
  "ctx.refreshing": "Refreshing…",
  "ctx.noContext": "Context reading unavailable",
  "ctx.contextLine": "Context {percent}% · ~{used} / {window}",
  "ctx.heroSaved": "Estimated net released",
  "ctx.heroMeasured": "Measured prompt drop",
  "ctx.heroMixed": "Released (measured first)",
  "ctx.savedEstimateHint": "ACC estimated net release; see measured drop beside the range",
  "ctx.forceTip": "{count} forced compression(s)",
  "ctx.tagTomb": "Tombstones {count}",
  "ctx.tombTitle": "Tombstones: {count} · lossless retrieval",
  "ctx.tombDetail": "{raw} raw → {tomb}",
  "ctx.tombSave": "saved {size}",
  "ctx.savedMeasuredHint": "Calculated from the measured prompt drop; estimates are hidden when measurement exists",
  "ctx.rangeMeasuredHint": "Before compression and remaining tokens derived from the measured drop; the estimated after value is hidden",
  "ctx.unitToken": "tok",
  "ctx.heroCount": "Compactions",
  "ctx.unitTimes": "",
  "ctx.kpiNormal": "Normal",
  "ctx.kpiStrong": "Strong",
  "ctx.kpiForced": "Forced",
  "ctx.kpiMicro": "Micro",
  "ctx.kpiSummary": "Avg summary",
  "ctx.historyTitle": "Compression history",
  "ctx.historyMeta": "{count} runs · {blocks} blocks",
  "ctx.emptyTitle": "No compressions yet",
  "ctx.emptyBody": "The first compression in this session will report released tokens, summary size and cache metrics here.",
  "ctx.unavailableTitle": "Compression service is not connected",
  "ctx.unavailableBody": "Make sure dsh-active-compression is installed and owns this preset.",
  "ctx.errorTitle": "Data is temporarily unavailable",
  "ctx.errorBody": "Could not read compression or checkpoint information. Try again shortly.",
  "ctx.refreshFailed": "Refresh failed: {message}",
  "ctx.retry": "Retry",
  "ctx.methodNormal": "Normal",
  "ctx.methodStrong": "Strong",
  "ctx.methodMicro": "Micro",
  "ctx.tagForced": "Forced",
  "ctx.tagDegraded": "Degraded",
  "ctx.metaFolded": "{n} folded",
  "ctx.metaKept": "{n} kept",
  "ctx.metaSummary": "summary {tokens}",
  "ctx.metaFoldedLabel": "Folded",
  "ctx.metaKeptLabel": "Kept",
  "ctx.metaSummaryLabel": "Summary",
  "ctx.unitBlock": "blocks",
  "ctx.metaDrop": "measured↓ {tokens}",
  "ctx.metaCache": "steady cache {percent}",
  "ctx.metaFaults": "rereads {n}",
  "ctx.mdTitle": "Markdown checkpoint",
  "ctx.mdWritten": "On disk",
  "ctx.mdMissing": "Not written",
  "ctx.mdEmpty": "Empty file",
  "ctx.mdError": "Read failed",
  "ctx.mdMissingHelp": "Write this session's checkpoint before compressing",
  "ctx.mdEmptyHelp": "The file exists but contains no bytes yet",
  "ctx.mdErrorHelp": "Checkpoint file metadata is unavailable",
  "ctx.mdOpenHint": "Open with the system default app",
  "ctx.mdOpen": "Open file",
  "ctx.mdOpenFolder": "Open folder",
  "ctx.mdFolderHint": "Reveal the checkpoint in File Explorer",
  "ctx.mdOpening": "Opening…",
  "ctx.mdOpenFailed": "Could not open checkpoint: {message}",
  "ctx.mdBytes": "{n} bytes",
  "ctx.mdUpdated": "Updated {when}",
  "ctx.footNote": "This session only · auto refresh 15s",
  "ctx.fetchedAt": "Updated at {time}",
  "ctx.justNow": "just now",
  "ctx.minutesAgo": "{n}m ago",
  "ctx.hoursAgo": "{n}h ago",
  "ctx.daysAgo": "{n}d ago",
};

const h = React.createElement;
const createPortal = typeof reactCreatePortal === "function" ? reactCreatePortal : null;

    const tr = (t, key, vars) => {
      let text = typeof t === "function" ? t(key) : (zh[key] ?? key);
      if (text === key && zh[key] !== undefined) text = zh[key];
      if (vars) for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{${name}}`, String(value));
      return text;
    };
    const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

    function fmtTokens(value) {
      const n = Math.abs(num(value));
      const sign = num(value) < 0 ? "−" : "";
      if (n >= 1e9) return sign + (n / 1e9).toFixed(2) + "B";
      if (n >= 1e6) return sign + (n / 1e6).toFixed(2) + "M";
      if (n >= 1e3) return sign + (n >= 1e5 ? Math.round(n / 1e3).toString() : (n / 1e3).toFixed(1)) + "k";
      return sign + String(Math.round(n));
    }

    function fmtBytes(value) {
      const n = Math.max(0, num(value));
      if (n < 1024) return `${Math.round(n)} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 1024 * 100 ? 1 : 0)} KiB`;
      if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(2)} MiB`;
      return `${(n / 1024 ** 3).toFixed(2)} GiB`;
    }

    function formatInt(value) {
      return Math.round(Math.max(0, num(value))).toLocaleString("en-US");
    }

    function fmtPercent(value, digits = 1) {
      if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
      return (Number(value) * 100).toFixed(digits) + "%";
    }

    function pad2(n) { return String(n).padStart(2, "0"); }

    function fmtStamp(timestamp) {
      const date = new Date(num(timestamp));
      if (!Number.isFinite(date.getTime()) || num(timestamp) <= 0) return "—";
      return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    }

    function fmtClock(timestamp) {
      const date = new Date(num(timestamp));
      if (!Number.isFinite(date.getTime()) || num(timestamp) <= 0) return "—";
      return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
    }

    function fmtRelative(timestamp, now, t) {
      const ts = num(timestamp);
      if (!Number.isFinite(ts) || ts <= 0) return "—";
      const delta = Math.max(0, num(now) - ts);
      const sec = Math.floor(delta / 1000);
      if (sec < 60) return tr(t, "ctx.justNow");
      const min = Math.floor(sec / 60);
      if (min < 60) return tr(t, "ctx.minutesAgo", { n: min });
      const hours = Math.floor(min / 60);
      if (hours < 24) return tr(t, "ctx.hoursAgo", { n: hours });
      const days = Math.floor(hours / 24);
      if (days < 30) return tr(t, "ctx.daysAgo", { n: days });
      return fmtStamp(ts);
    }

    function readContext(pressure) {
      if (pressure === undefined || pressure === null) return null;
      const used = pressure.projectedTokens ?? pressure.pressureTokens;
      const contextWindow = pressure.contextWindow;
      if (typeof used !== "number" || typeof contextWindow !== "number" || contextWindow <= 0) return null;
      return { used, window: contextWindow, percent: clamp(Math.round((used / contextWindow) * 100), 0, 100) };
    }

    function useProjectionSafe(props, key) {
      if (typeof props.useProjection !== "function") return undefined;
      try { return props.useProjection(key); } catch { return undefined; }
    }

    function summarizeRows(rows) {
      const list = Array.isArray(rows) ? rows : [];
      let normal = 0, strong = 0, forced = 0, micro = 0, degraded = 0;
      let savedTokens = 0, foldedBlocks = 0, summaryTokens = 0, avoidedTokens = 0, pageFaults = 0;
      let archivedTools = 0, archivedRawBytes = 0, archivedTombBytes = 0;
      for (const row of list) {
        if (row?.method === "strong") strong += 1; else if (row?.method === "micro") micro += 1; else normal += 1;
        if (row?.forced === true) forced += 1;
        if (row?.degradedAppend === true) degraded += 1;
        savedTokens += Math.max(0, num(row?.savedTokens));
        foldedBlocks += Math.max(0, num(row?.compressedCount));
        summaryTokens += Math.max(0, num(row?.summaryTokens));
        archivedTools += Math.max(0, Math.round(num(row?.archivedToolCount)));
        archivedRawBytes += Math.max(0, num(row?.archivedRawBytes));
        archivedTombBytes += Math.max(0, num(row?.archivedTombBytes));
        avoidedTokens += Math.max(0, num(row?.avoidedTokens));
        pageFaults += Math.max(0, num(row?.pageFaults));
      }
      return {
        count: list.length, normal, strong, forced, micro, degraded, savedTokens, foldedBlocks, avoidedTokens, pageFaults, archivedTools, archivedRawBytes, archivedTombBytes,
        averageSummaryTokens: list.length === 0 ? 0 : Math.round(summaryTokens / list.length),
      };
    }

    function reductionPercent(row) {
      const before = num(row?.tokensBefore);
      if (before <= 0) return null;
      const drop = row?.promptDropTokens;
      const reduced = drop !== null && drop !== undefined && Number.isFinite(Number(drop)) ? Math.max(0, Number(drop)) : Math.max(0, num(row.savedTokens));
      return clamp((reduced / before) * 100, 0, 100);
    }

    function checkpointModel(checkpoint, now, t) {
      if (!checkpoint || typeof checkpoint !== "object") {
        return { tone: "err", status: tr(t, "ctx.mdError"), title: tr(t, "ctx.mdErrorHelp"), size: null, bytes: null, when: null };
      }
      if (checkpoint.exists === true) {
        const size = Math.max(0, num(checkpoint.sizeBytes));
        if (size === 0) return { tone: "warn", status: tr(t, "ctx.mdEmpty"), title: tr(t, "ctx.mdEmptyHelp"), size: fmtBytes(0), bytes: tr(t, "ctx.mdBytes", { n: formatInt(0) }), when: checkpoint.mtimeMs ? fmtRelative(checkpoint.mtimeMs, now, t) : null };
        return { tone: "ok", status: tr(t, "ctx.mdWritten"), title: "", size: fmtBytes(size), bytes: tr(t, "ctx.mdBytes", { n: formatInt(size) }), when: checkpoint.mtimeMs ? fmtRelative(checkpoint.mtimeMs, now, t) : null };
      }
      if (checkpoint.reason === "missing") {
        return { tone: "off", status: tr(t, "ctx.mdMissing"), title: tr(t, "ctx.mdMissingHelp"), size: null, bytes: null, when: null };
      }
      return { tone: "err", status: tr(t, "ctx.mdError"), title: tr(t, "ctx.mdErrorHelp"), size: null, bytes: null, when: null };
    }

    function checkpointFileLabel(checkpoint, sessionId) {
      const sid = String(sessionId || "session");
      const short = sid.length > 18 ? `${sid.slice(0, 15)}…` : sid;
      return `ACC_CHECKPOINT.${short}.md`;
    }

    function hideNativeMeter(root) {
      const doc = root?.ownerDocument;
      const view = doc?.defaultView;
      const dock = root?.closest?.("[data-composer-dock]");
      if (!doc || !view || !dock) return () => {};
      const hidden = new Map();
      const reconcile = () => {
        for (const sibling of Array.from(dock.children)) {
          if (!(sibling instanceof view.HTMLElement) || sibling.tagName !== "SPAN") continue;
          if (sibling.contains(root) || hidden.has(sibling)) continue;
          if (sibling.hasAttribute("data-slot-entry")
            || sibling.hasAttribute("data-spine-context-root")
            || sibling.hasAttribute("data-context-dock-root")
            || sibling.hasAttribute("data-ctxwin-root")
            || sibling.hasAttribute("data-dsh-token-total-stat")) continue;
          if (sibling.querySelector('button[aria-haspopup="dialog"] svg[viewBox="0 0 14 14"] circle[cx="7"][cy="7"][r="5.5"]') === null) continue;
          hidden.set(sibling, {
            display: sibling.style.getPropertyValue("display"),
            priority: sibling.style.getPropertyPriority("display"),
          });
          sibling.setAttribute("data-ctx-dock-native", "");
          sibling.style.setProperty("display", "none", "important");
        }
      };
      reconcile();
      const observer = new view.MutationObserver(reconcile);
      observer.observe(dock, { childList: true, subtree: true });
      return () => {
        observer.disconnect();
        for (const [element, previous] of hidden) {
          element.removeAttribute("data-ctx-dock-native");
          if (previous.display === "") element.style.removeProperty("display");
          else element.style.setProperty("display", previous.display, previous.priority);
        }
        hidden.clear();
      };
    }

    function RefreshIcon({ spinning }) {
      return h("svg", { viewBox: "0 0 24 24", width: 15, height: 15, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", className: spinning ? "ctx-spin" : "", "aria-hidden": "true" },
        h("path", { d: "M20 11a8.1 8.1 0 0 0-14.9-3.6L4 9" }),
        h("path", { d: "M4 4v5h5" }),
        h("path", { d: "M4 13a8.1 8.1 0 0 0 14.9 3.6L20 15" }),
        h("path", { d: "M20 20v-5h-5" }),
      );
    }

    function OpenFileIcon() {
      return h("svg", { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        h("path", { d: "M14 4h6v6" }),
        h("path", { d: "M20 4 11 13" }),
        h("path", { d: "M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4" }),
      );
    }

    function FolderIcon() {
      return h("svg", { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        h("path", { d: "M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2a2 2 0 0 1 1.5.7l1.1 1.3h7.2A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z" }),
      );
    }

    function EmptyState({ kind, t }) {
      const unavailable = kind === "unavailable";
      const error = kind === "error";
      const loading = kind === "loading";
      return h("div", { className: "ctx-empty", "data-acc-empty": kind },
        h("div", { className: "ctx-empty-ico" },
          h("svg", { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", className: loading ? "ctx-spin" : "", "aria-hidden": "true" },
            loading
              ? h("path", { key: "spin", d: "M20 11a8.1 8.1 0 0 0-14.9-3.6L4 9M4 4v5h5M4 13a8.1 8.1 0 0 0 14.9 3.6L20 15M20 20v-5h-5" })
              : error
              ? [h("path", { key: "a", d: "M12 9v4" }), h("path", { key: "b", d: "M12 17h.01" }), h("path", { key: "c", d: "M10.3 3.7 2.4 17.2A2 2 0 0 0 4.1 20h15.8a2 2 0 0 0 1.7-2.8L13.7 3.7a2 2 0 0 0-3.4 0Z" })]
              : [h("path", { key: "a", d: "M4 7.5 12 3l8 4.5v9L12 21l-8-4.5z" }), h("path", { key: "b", d: "m4 7.5 8 4.5 8-4.5" }), h("path", { key: "c", d: "M12 12v9" })],
          ),
        ),
        h("div", { className: "ctx-empty-title" }, tr(t, loading ? "ctx.loadingTitle" : error ? "ctx.errorTitle" : unavailable ? "ctx.unavailableTitle" : "ctx.emptyTitle")),
        h("div", { className: "ctx-empty-text" }, tr(t, loading ? "ctx.loadingBody" : error ? "ctx.errorBody" : unavailable ? "ctx.unavailableBody" : "ctx.emptyBody")),
      );
    }

    function TombIcon() {
      return h("svg", { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        h("path", { d: "M7 21V8a5 5 0 0 1 10 0v13M5 21h14M10 11h4M12 9v4" }),
      );
    }

    function HistoryEntry({ row, t }) {
      const strong = row.method === "strong";
      const micro = row.method === "micro";
      const saved = Math.max(0, num(row.savedTokens));
      const pct = reductionPercent(row);
      const cache = fmtPercent(row.prefixRetention, 1);
      const drop = row.promptDropTokens;
      const measured = drop !== null && drop !== undefined && Number.isFinite(Number(drop));
      const after = measured ? Math.max(0, num(row.tokensBefore) - Math.max(0, Number(drop))) : num(row.tokensAfter);
      const folded = Math.round(num(row.compressedCount));
      const kept = Math.round(num(row.keptCount));
      return h("div", { className: "ctx-entry", "data-method": micro ? "micro" : strong ? "strong" : "normal" },
        h("div", { className: "ctx-entry-top" },
          h("div", { className: "ctx-tags" },
            h("span", { className: "ctx-tag " + (strong ? "ctx-tag-strong" : micro ? "ctx-tag-micro" : "ctx-tag-normal") }, tr(t, strong ? "ctx.methodStrong" : micro ? "ctx.methodMicro" : "ctx.methodNormal")),
            row.forced === true && h("span", { className: "ctx-tag ctx-tag-forced" }, tr(t, "ctx.tagForced")),
            num(row.archivedToolCount) > 0 && h("span", { className: "ctx-tag ctx-tag-tomb" }, tr(t, "ctx.tagTomb", { count: Math.round(num(row.archivedToolCount)) })),
            row.degradedAppend === true && h("span", { className: "ctx-tag ctx-tag-degraded" }, tr(t, "ctx.tagDegraded")),
          ),
          h("span", { className: "ctx-time" }, fmtStamp(row.timestamp)),
        ),
        h("div", { className: "ctx-entry-main" },
          h("div", { className: "ctx-range-group" },
            h("span", { className: "ctx-range", title: measured ? tr(t, "ctx.rangeMeasuredHint") : undefined }, h("b", null, fmtTokens(row.tokensBefore)), " → ", h("b", null, fmtTokens(after))),
            measured && h("span", { className: "ctx-measured", title: tr(t, "ctx.savedMeasuredHint") }, "↓" + fmtTokens(drop)),
          ),
          measured
            ? h("span", { className: "ctx-saved", title: tr(t, "ctx.savedMeasuredHint") }, pct === null ? null : h("small", null, "−" + pct.toFixed(1) + "%"))
            : h("span", { className: "ctx-saved", title: tr(t, "ctx.savedEstimateHint") }, "≈−" + fmtTokens(saved), pct === null ? null : h("small", null, "−" + pct.toFixed(1) + "%")),
        ),
        h("div", { className: "ctx-meta" },
          h("span", { className: "ctx-meta-item" }, tr(t, "ctx.metaFoldedLabel"), " ", String(folded), h("small", { className: "ctx-unit" }, " ", tr(t, "ctx.unitBlock"))),
          h("span", { className: "ctx-meta-item" }, tr(t, "ctx.metaKeptLabel"), " ", String(kept), h("small", { className: "ctx-unit" }, " ", tr(t, "ctx.unitBlock"))),
          h("span", { className: "ctx-meta-item" }, tr(t, "ctx.metaSummaryLabel"), " ", fmtTokens(row.summaryTokens), h("small", { className: "ctx-unit" }, " ", tr(t, "ctx.unitToken"))),
          num(row.pageFaults) > 0 && h("span", null, tr(t, "ctx.metaFaults", { n: Math.round(num(row.pageFaults)) })),
          cache !== null && h("span", { className: "ctx-meta-cache" + (num(row.prefixRetention) >= 0.9 ? " is-good" : "") }, tr(t, "ctx.metaCache", { percent: cache })),
        ),
      );
    }

    function ContextDock(props) {
      const { t } = props;
      const pressure = useProjectionSafe(props, PRESSURE_KEY);
      const context = readContext(pressure);
      const [open, setOpen] = React.useState(false);
      const [state, setState] = React.useState({ loading: false, refreshing: false, data: null, error: null });
      const [openingTarget, setOpeningTarget] = React.useState(null);
      const [openError, setOpenError] = React.useState(null);
      const rootRef = React.useRef(null);
      const panelRef = React.useRef(null);
      const [position, setPosition] = React.useState(null);
      const requestId = React.useRef(0);
      const checkpointRequestId = React.useRef(0);
      const mounted = React.useRef(true);
      React.useEffect(() => () => { mounted.current = false; requestId.current += 1; }, []);

      const load = React.useCallback((force = false) => {
        if (typeof props.loadData !== "function") {
          setState({ loading: false, refreshing: false, data: null, error: "loader unavailable" });
          return;
        }
        const id = ++requestId.current;
        setState((previous) => ({ ...previous, loading: previous.data === null, refreshing: previous.data !== null, error: null }));
        Promise.resolve()
          .then(() => props.loadData(props.sessionId, { force: force === true }))
          .then((data) => {
            if (!mounted.current || id !== requestId.current) return;
            setState({ loading: false, refreshing: false, data, error: null });
          })
          .catch((reason) => {
            if (!mounted.current || id !== requestId.current) return;
            setState((previous) => ({ ...previous, loading: false, refreshing: false, error: String(reason?.message ?? reason) }));
          });
      }, [props.loadData, props.sessionId]);

      const refreshCheckpointOnly = React.useCallback(() => {
        if (typeof props.refreshCheckpoint !== "function") return;
        const seq = ++checkpointRequestId.current;
        Promise.resolve()
          .then(() => props.refreshCheckpoint(props.sessionId))
          .then((checkpoint) => {
            if (!mounted.current || seq !== checkpointRequestId.current) return;
            setState((previous) => previous.data === null ? previous : { ...previous, data: { ...previous.data, checkpoint }, error: null });
          })
          .catch(() => {});
      }, [props.refreshCheckpoint, props.sessionId]);

      const openCheckpoint = (target = "file") => {
        if (openingTarget !== null) return;
        if (typeof props.openCheckpoint !== "function") { setOpenError("unavailable"); return; }
        setOpeningTarget(target);
        setOpenError(null);
        Promise.resolve()
          .then(() => props.openCheckpoint(props.sessionId, target))
          .then((result) => {
            if (!mounted.current) return;
            setOpeningTarget(null);
            if (result?.ok === true) return;
            setOpenError(String(result?.message ?? "unavailable"));
          })
          .catch((reason) => {
            if (!mounted.current) return;
            setOpeningTarget(null);
            setOpenError(String(reason?.message ?? reason));
          });
      };

      React.useEffect(() => {
        load(false);
      }, [load]);

      React.useEffect(() => {
        if (typeof props.subscribeAcc !== "function" || typeof props.peekAcc !== "function") return undefined;
        return props.subscribeAcc(() => {
          const acc = props.peekAcc(props.sessionId);
          if (acc === null) return;
          setState((previous) => previous.data === null ? previous : { ...previous, data: { ...previous.data, acc, fetchedAt: acc.fetchedAt ?? previous.data.fetchedAt } });
          // ACC rows just changed (e.g. a compression finished): refresh checkpoint metadata too.
          refreshCheckpointOnly();
        });
      }, [props.subscribeAcc, props.peekAcc, props.sessionId, refreshCheckpointOnly]);

      React.useEffect(() => {
        if (!open) return;
        load(false);
        // First open must never reuse checkpoint metadata cached before a compression.
        refreshCheckpointOnly();
      }, [open, load, refreshCheckpointOnly]);

      React.useEffect(() => {
        if (open) return;
        setOpeningTarget(null);
        setOpenError(null);
      }, [open]);

      React.useLayoutEffect(() => {
        if (context === null) return undefined;
        const root = rootRef.current;
        if (root === null || root === undefined) return undefined;
        return hideNativeMeter(root);
      }, [context !== null]);

      React.useEffect(() => {
        if (!open) return undefined;
        const onPointerDown = (event) => {
          const target = event.target;
          if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return;
          setOpen(false);
        };
        const onKeyDown = (event) => { if (event.key === "Escape") setOpen(false); };
        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown);
        return () => {
          document.removeEventListener("pointerdown", onPointerDown, true);
          document.removeEventListener("keydown", onKeyDown);
        };
      }, [open]);

      React.useLayoutEffect(() => {
        if (!open) { setPosition(null); return undefined; }
        const place = () => {
          const anchor = rootRef.current?.getBoundingClientRect();
          const panel = panelRef.current;
          if (!anchor || !panel) return;
          const width = panel.offsetWidth;
          const height = panel.offsetHeight;
          let left = anchor.left;
          if (left + width > window.innerWidth - 12) left = Math.max(12, window.innerWidth - width - 12);
          let top = anchor.top - height - 8;
          if (top < 12) top = anchor.bottom + 8;
          if (top + height > window.innerHeight - 12) top = Math.max(12, window.innerHeight - height - 12);
          setPosition({ left, top });
        };
        place();
        window.addEventListener("resize", place);
        window.addEventListener("scroll", place, true);
        return () => {
          window.removeEventListener("resize", place);
          window.removeEventListener("scroll", place, true);
        };
      }, [open, state.loading, state.refreshing, state.data, state.error, openError]);

      const percent = context?.percent ?? null;
      const dash = CTX_CIRCUMFERENCE * ((percent ?? 0) / 100);
      const data = state.data;
      const acc = data?.acc;
      const available = acc?.available === true;
      const rows = available && Array.isArray(acc.rows) ? acc.rows : [];
      const summary = summarizeRows(rows);
      const measuredRows = rows.filter((row) => row.promptDropTokens !== null && row.promptDropTokens !== undefined && Number.isFinite(Number(row.promptDropTokens)));
      const releasedTokens = rows.reduce((sum, row) => sum + (row.promptDropTokens !== null && row.promptDropTokens !== undefined && Number.isFinite(Number(row.promptDropTokens)) ? Math.max(0, Number(row.promptDropTokens)) : Math.max(0, num(row.savedTokens))), 0);
      const heroLabelKey = measuredRows.length === 0 ? "ctx.heroSaved" : measuredRows.length === rows.length ? "ctx.heroMeasured" : "ctx.heroMixed";
      const now = Date.now();
      const initialLoading = state.loading && data === null;
      const checkpoint = initialLoading
        ? { tone: "loading", status: tr(t, "ctx.loading"), title: tr(t, "ctx.mdLoadingHelp"), size: null, bytes: null, when: null }
        : checkpointModel(data?.checkpoint, now, t);
      const mdToneClass = checkpoint.tone === "ok" ? "is-ok" : checkpoint.tone === "warn" ? "is-warn" : checkpoint.tone === "err" ? "is-err" : "";
      const connClass = state.loading ? "ctx-conn-loading" : available ? "ctx-conn-ok" : "ctx-conn-off";
      const connText = state.loading ? tr(t, "ctx.loading") : available ? tr(t, "ctx.connected") : tr(t, "ctx.disconnected");

      const trigger = h("span", { ref: rootRef, className: "ctx-root", "data-context-dock-root": "", key: "ctx-root" },
        h("button", {
          type: "button",
          className: "ctx-trigger",
          title: percent === null ? tr(t, "ctx.triggerPlain") : tr(t, "ctx.trigger", { percent }),
          "aria-label": percent === null ? tr(t, "ctx.triggerPlain") : tr(t, "ctx.trigger", { percent }),
          "aria-haspopup": "dialog",
          "aria-expanded": open,
          onClick: () => setOpen(!open),
        },
          h("svg", { viewBox: "0 0 14 14", width: 14, height: 14, "aria-hidden": "true" },
            h("circle", { className: "ctx-track", cx: 7, cy: 7, r: CTX_RADIUS }),
            h("circle", { className: "ctx-fill", cx: 7, cy: 7, r: CTX_RADIUS, strokeDasharray: `${dash} ${CTX_CIRCUMFERENCE}`, transform: "rotate(-90 7 7)" }),
          ),
          percent !== null && percent + "%",
        ),
      );

      let body;
      if (state.loading && data === null) {
        body = h(EmptyState, { kind: "loading", t });
      } else if (data === null) {
        body = h("div", null,
          h(EmptyState, { kind: "error", t }),
          h("div", { style: { display: "flex", justifyContent: "center", marginTop: "8px" } },
            h("button", { type: "button", className: "ctx-tag ctx-tag-normal", style: { border: "none", cursor: "pointer", height: "24px", padding: "0 11px", fontFamily: "inherit" }, onClick: () => load(true) }, tr(t, "ctx.retry")),
          ),
        );
      } else if (!available) {
        body = h(EmptyState, { kind: "unavailable", t });
      } else if (summary.count === 0) {
        body = h(EmptyState, { kind: "empty", t });
      } else {
        body = h(React.Fragment, null,
          h("div", { className: "ctx-hero" },
            h("div", null,
              h("span", { className: "ctx-hero-label" }, tr(t, heroLabelKey)),
              h("div", { className: "ctx-hero-value" }, "−" + fmtTokens(releasedTokens), h("small", { className: "ctx-unit" }, " ", tr(t, "ctx.unitToken"))),
            ),
            h("div", { className: "ctx-hero-side" },
              h("div", { className: "ctx-count-line" },
                h("b", null, String(summary.count)),
                summary.forced > 0 && h("button", { type: "button", className: "ctx-force-badge", "aria-label": tr(t, "ctx.forceTip", { count: summary.forced }) },
                  "!",
                  h("span", { className: "ctx-force-tip", role: "tooltip" }, tr(t, "ctx.forceTip", { count: summary.forced })),
                ),
              ),
              h("span", null, tr(t, "ctx.heroCount")),
            ),
          ),
          h("div", { className: "ctx-kpis" },
            h("div", { className: "ctx-kpi" }, h("span", { className: "ctx-kpi-v" }, String(summary.micro)), h("span", { className: "ctx-kpi-l" }, tr(t, "ctx.kpiMicro"))),
            h("div", { className: "ctx-kpi" }, h("span", { className: "ctx-kpi-v" }, String(summary.normal)), h("span", { className: "ctx-kpi-l" }, tr(t, "ctx.kpiNormal"))),
            h("div", { className: "ctx-kpi" }, h("span", { className: "ctx-kpi-v is-strong" }, String(summary.strong)), h("span", { className: "ctx-kpi-l" }, tr(t, "ctx.kpiStrong"))),
            h("div", { className: "ctx-kpi" }, h("span", { className: "ctx-kpi-v" }, fmtTokens(summary.averageSummaryTokens), h("small", { className: "ctx-unit" }, " ", tr(t, "ctx.unitToken"))), h("span", { className: "ctx-kpi-l" }, tr(t, "ctx.kpiSummary"))),
          ),
          summary.archivedTools > 0 && h("div", { className: "ctx-tomb" },
            h("span", { className: "ctx-tomb-ico" }, h(TombIcon)),
            h("div", { className: "ctx-tomb-main" },
              h("b", null, tr(t, "ctx.tombTitle", { count: summary.archivedTools })),
              h("div", { className: "ctx-tomb-meta" },
                h("span", null, tr(t, "ctx.tombDetail", { raw: fmtBytes(summary.archivedRawBytes), tomb: fmtBytes(summary.archivedTombBytes) })),
                summary.archivedRawBytes > summary.archivedTombBytes && h("strong", null, tr(t, "ctx.tombSave", { size: fmtBytes(summary.archivedRawBytes - summary.archivedTombBytes) })),
              ),
            ),
          ),
          h("div", { className: "ctx-sep", "aria-hidden": "true" }),
          h("div", { className: "ctx-subhead" },
            h("span", { className: "ctx-subtitle" }, tr(t, "ctx.historyTitle")),
            h("span", { className: "ctx-subtotal" }, tr(t, "ctx.historyMeta", { count: summary.count, blocks: summary.foldedBlocks })),
          ),
          h("div", { className: "ctx-history" }, rows.map((row) => h(HistoryEntry, { key: row.id ?? `${row.sessionId}:${row.seq}`, row, t }))),
        );
      }

      const panel = open && h("div", {
        ref: panelRef,
        className: "ctx-panel",
        role: "dialog",
        tabIndex: -1,
        "aria-label": tr(t, "ctx.title"),
        "data-acc-panel": "",
        style: { left: position === null ? -9999 : position.left, top: position === null ? -9999 : position.top, visibility: position === null ? "hidden" : "visible" },
      },
        h("div", { className: "ctx-head" },
          h("div", { className: "ctx-mark", "aria-hidden": "true" },
            h("svg", { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" },
              h("path", { d: "M4 6h16" }),
              h("path", { d: "M7 12h10" }),
              h("path", { d: "M10 18h4" }),
            ),
          ),
          h("div", { className: "ctx-head-main" },
            h("div", { className: "ctx-title-line" },
              h("span", { className: "ctx-title" }, tr(t, "ctx.title")),
              h("span", { className: "ctx-conn " + connClass }, connText),
            ),
            h("div", { className: "ctx-sub" }, context === null ? tr(t, "ctx.noContext") : tr(t, "ctx.contextLine", { percent, used: fmtTokens(context.used), window: fmtTokens(context.window) })),
          ),
          h("button", { type: "button", className: "ctx-iconbtn", title: tr(t, "ctx.refresh"), "aria-label": tr(t, "ctx.refresh"), disabled: state.loading || state.refreshing, onClick: () => load(true) },
            h(RefreshIcon, { spinning: state.loading || state.refreshing }),
          ),
        ),
        context !== null && h("div", { className: "ctx-meter", "aria-hidden": "true" },
          h("div", { className: "ctx-meter-fill", style: { width: percent + "%" } }),
          [40, 60, 80].map((mark) => h("span", { key: mark, className: "ctx-meter-tick", style: { left: mark + "%" } })),
        ),
        state.error !== null && h("div", { className: "ctx-banner", role: "alert" }, tr(t, "ctx.refreshFailed", { message: state.error })),
        openError !== null && h("div", { className: "ctx-banner", role: "alert" }, tr(t, "ctx.mdOpenFailed", { message: openError })),
        body,
        h("div", { className: "ctx-sep", "aria-hidden": "true" }),
        h("div", { className: "ctx-subhead" },
          h("span", { className: "ctx-subtitle" }, tr(t, "ctx.mdTitle")),
          h("span", { className: "ctx-md-status ctx-md-" + checkpoint.tone }, checkpoint.status),
        ),
        h("div", { className: "ctx-md-card " + mdToneClass },
          h("div", { className: "ctx-md-ico", "aria-hidden": "true" },
            h("svg", { viewBox: "0 0 24 24", width: 17, height: 17, fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" },
              h("path", { d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" }),
              h("path", { d: "M14 3v5h5" }),
              h("path", { d: "M8.5 13h7" }),
              h("path", { d: "M8.5 16.5h5" }),
            ),
          ),
          h("div", { className: "ctx-md-main" },
            checkpoint.size !== null
              ? h(React.Fragment, null,
                  h("div", { className: "ctx-md-line" },
                    h("span", { className: "ctx-md-size" }, checkpoint.size),
                    h("span", { className: "ctx-md-bytes" }, checkpoint.bytes),
                  ),
                  checkpoint.when !== null && h("div", { className: "ctx-md-when" }, tr(t, "ctx.mdUpdated", { when: checkpoint.when })),
                )
              : h("div", { className: "ctx-md-help" }, checkpoint.title),
          ),
          checkpoint.size !== null && h("div", { className: "ctx-md-actions" },
            h("button", {
              type: "button",
              className: "ctx-md-btn",
              "data-action": "file",
              title: tr(t, "ctx.mdOpenHint"),
              "aria-label": tr(t, "ctx.mdOpen"),
              disabled: openingTarget !== null,
              onClick: () => openCheckpoint("file"),
            }, openingTarget === "file" ? h(RefreshIcon, { spinning: true }) : h(OpenFileIcon)),
            h("button", {
              type: "button",
              className: "ctx-md-btn",
              "data-action": "folder",
              title: tr(t, "ctx.mdFolderHint"),
              "aria-label": tr(t, "ctx.mdOpenFolder"),
              disabled: openingTarget !== null,
              onClick: () => openCheckpoint("folder"),
            }, openingTarget === "folder" ? h(RefreshIcon, { spinning: true }) : h(FolderIcon)),
          ),
        ),
        h("div", { className: "ctx-foot" },
          data?.fetchedAt ? h("span", null, tr(t, "ctx.fetchedAt", { time: fmtClock(data.fetchedAt) })) : h("span", null, state.refreshing ? tr(t, "ctx.refreshing") : ""),
        ),
      );

      return h(React.Fragment, null, trigger, open && (createPortal !== null ? createPortal(panel, document.body) : panel));
    }

    async function fetchCheckpoint(sessionId, signal) {
      try {
        const response = await fetch(`${CHECKPOINT_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`, { method: "GET", cache: "no-store", signal });
        let wire;
        try { wire = await response.json(); } catch { throw new Error(`HTTP ${response.status}`); }
        if (!wire || wire.ok !== true) throw new Error(wire?.error?.message ?? `HTTP ${response.status}`);
        return wire.value.checkpoint;
      } catch (error) {
        if (signal?.aborted) throw error;
        return { exists: false, sizeBytes: 0, mtimeMs: null, path: `.acc-checkpoints/ACC_CHECKPOINT.${sessionId}.md`, reason: "request-failed", message: String(error?.message ?? error) };
      }
    }

    const plugin = {
      inject: ["slots", "locale", "remote"],
      apply(ctx, options = {}) {
        const isEnabled = typeof options?.isEnabled === "function" ? options.isEnabled : () => true;
        const AccDockSlot = (props) => {
          const [enabled, setEnabled] = React.useState(() => isEnabled());
          React.useEffect(() => {
            const sync = () => setEnabled(isEnabled());
            sync();
            return typeof options?.subscribe === "function" ? options.subscribe(sync) : undefined;
          }, []);
          if (!enabled) return null;
          return h(ContextDock, { ...props, t, loadData, openCheckpoint: requestOpenCheckpoint, refreshCheckpoint: (sessionId) => fetchCheckpoint(sessionId), peekAcc, subscribeAcc });
        };
        const t = typeof ctx.locale?.bind === "function" ? ctx.locale.bind(NS) : (key) => zh[key] ?? key;
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), "context-dock: dictionary");

        ctx.effect(() => {
          const style = document.createElement("style");
          style.dataset.pluginCss = "dsh-context-dock";
          style.textContent = CSS;
          document.head.appendChild(style);
          return () => style.remove();
        }, "context-dock: styles");

        // ACC mounts its Typert remote as `remote.activeCompression`. Reading
        // that namespace through the un-injected proxy can throw or stay
        // undefined, so bind it through Cordis' scoped injection exactly like
        // ACC's own settings client does. The callback runs whenever the
        // service is present and its cleanup drops the stale binding on reload.
        let accRemote = null;
        let accCache = null;
        let accInflight = null;
        const accListeners = new Set();
        const notifyAcc = () => {
          for (const listener of Array.from(accListeners)) {
            try { listener(); } catch {}
          }
        };
        const filteredAcc = (snapshot, sessionId, cached) => ({
          available: true, reason: null, rows: snapshot.rows.filter((row) => row?.sessionId === sessionId), fetchedAt: snapshot.at ?? snapshot.fetchedAt, cached,
        });
        ctx.inject(["remote.activeCompression"], (child) => {
          try { accRemote = child.remote?.activeCompression ?? null; } catch { accRemote = null; }
          child.effect(() => () => { accRemote = null; accCache = null; accInflight = null; }, "context-dock: ACC remote binding");
        });

        const fetchAccNetwork = async () => {
          let api = accRemote;
          if (!api) { try { api = ctx.remote?.activeCompression; } catch { api = undefined; } }
          if (!api || typeof api.overview !== "function") return { available: false, reason: "not-connected", rows: [] };
          if (accInflight !== null) return accInflight;
          let pending;
          pending = (async () => {
            try {
              const result = await api.overview(new AbortController().signal);
              if (!result || result.ok !== true) return { available: false, reason: "remote-error", message: String(result?.error?.message ?? "compression overview failed"), rows: [] };
              const all = Array.isArray(result.value?.rows) ? result.value.rows : [];
              accCache = { rows: all, at: Date.now() };
              notifyAcc();
              return { available: true, reason: null, rows: all, fetchedAt: accCache.at, cached: false };
            } catch (error) {
              return { available: false, reason: "remote-error", message: String(error?.message ?? error), rows: [] };
            } finally {
              if (accInflight === pending) accInflight = null;
            }
          })();
          accInflight = pending;
          return pending;
        };

        const readAcc = async (sessionId, force = false) => {
          if (!force && accCache !== null) return filteredAcc(accCache, sessionId, true);
          const fresh = await fetchAccNetwork();
          return fresh.available === true ? filteredAcc(fresh, sessionId, false) : fresh;
        };

        const peekAcc = (sessionId) => accCache === null ? null : filteredAcc(accCache, sessionId, true);
        const subscribeAcc = (listener) => {
          accListeners.add(listener);
          return () => accListeners.delete(listener);
        };

        // Background refresher: keeps the shared snapshot warm whether or not
        // the panel is open. Opening the panel only reads this cache; a manual
        // refresh forces a fresh ACC overview and broadcasts it to subscribers.
        let backgroundDisposed = false;
        let backgroundTimer = null;
        let backgroundStarted = false;
        const scheduleBackground = (delay) => {
          if (backgroundDisposed) return;
          if (backgroundTimer !== null) clearTimeout(backgroundTimer);
          backgroundTimer = setTimeout(runBackground, delay);
        };
        const runBackground = async () => {
          if (backgroundDisposed) return;
          let delay = ACC_BACKGROUND_MS;
          try {
            if (typeof document === "undefined" || document.visibilityState !== "hidden") {
              const result = await fetchAccNetwork();
              if (result.available !== true) delay = 2000;
            }
          } catch {
            delay = 2000;
          } finally {
            scheduleBackground(delay);
          }
        };
        ctx.effect(() => {
          const onVisibility = () => {
            if (document.visibilityState !== "visible" || backgroundDisposed) return;
            if (backgroundTimer !== null) { clearTimeout(backgroundTimer); backgroundTimer = null; }
            runBackground();
          };
          if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", onVisibility);
          if (!backgroundStarted) { backgroundStarted = true; runBackground(); }
          return () => {
            backgroundDisposed = true;
            if (backgroundTimer !== null) clearTimeout(backgroundTimer);
            document.removeEventListener?.("visibilitychange", onVisibility);
            accListeners.clear();
          };
        }, "context-dock: ACC background refresh");

        const loadData = async (sessionId, options = {}) => {
          const [accResult, checkpointResult] = await Promise.allSettled([
            readAcc(sessionId, options.force === true),
            fetchCheckpoint(sessionId),
          ]);
          const acc = accResult.status === "fulfilled" ? accResult.value : { available: false, reason: "remote-error", message: String(accResult.reason?.message ?? accResult.reason), rows: [] };
          const checkpoint = checkpointResult.status === "fulfilled" ? checkpointResult.value : { exists: false, sizeBytes: 0, mtimeMs: null, path: `.acc-checkpoints/ACC_CHECKPOINT.${sessionId}.md`, reason: "request-failed" };
          return { acc, checkpoint, fetchedAt: acc.fetchedAt ?? Date.now() };
        };

        const requestOpenCheckpoint = async (sessionId, target = "file") => {
          try {
            const response = await fetch(`${CHECKPOINT_OPEN_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}&target=${encodeURIComponent(target)}`, { method: "POST" });
            let wire;
            try { wire = await response.json(); } catch { throw new Error(`HTTP ${response.status}`); }
            if (!wire || wire.ok !== true) throw new Error(wire?.error?.message ?? `HTTP ${response.status}`);
            return { ok: true };
          } catch (error) {
            return { ok: false, message: String(error?.message ?? error) };
          }
        };

        ctx.effect(() => {
          try {
            ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register(
              { name: "conversation.composer.dock", id: "active-compression#dock", order: 100, locale: NS },
              AccDockSlot,
            ));
          } catch (error) {
            ctx.logger?.debug?.("context-dock: registration skipped: " + String(error?.message ?? error));
          }
        }, "context-dock: composer dock");

        return () => {};
      },
      __test: {
        readContext, summarizeRows, reductionPercent, checkpointModel, checkpointFileLabel,
        fmtTokens, fmtBytes, fmtPercent, fmtStamp, fmtRelative, ContextDock, CSS, dictionaries: { zh, en },
      },
    };

/** Mount the ACC dock on an already injected client context. */
export function applyAccDock(ctx, options = {}) {
  return plugin.apply(ctx, options)
}
export const accDockInject = plugin.inject
export const accDockTest = plugin.__test
