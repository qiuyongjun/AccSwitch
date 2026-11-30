/**
 * 用量图表 · **统一外壳**（P3）。
 *
 * ## 为什么需要它
 *
 * PLAN §3.10 第 4/8/9 条要求每张图都具备：**标题 + 图注 + `role="img"` + 中文 aria-label**
 * （看不了图的人拿到同样的信息），以及**图/表互切**（看到同一份数据）与**导出**。
 * 改造前这些散在 12+ 张图里，各写一遍必然漂移（有的漏 aria-label，有的没有图注）。
 *
 * ## 契约
 *
 * - `role="img"` + `aria-label` 由本壳**统一兜底**（调用方只给文本，不给属性）；
 * - 图注**必须**由 `lib/chart-caption.ts` 产出后传入（本壳不生成、不校验内容，靠约定）；
 * - 图/表互切：给 `tableFallback` 即出现切换器（同一份数据的两种形态，不是第二个「看起来能切」的控件）；
 * - 导出：内联计算样式（`var(--color-*)` 脱离文档会失效）后画成 PNG，并带上标题 / 图注 /
 *   时间范围 / 图例 / 环形中心值 / 导出时间（纯 DOM 图设 `exportable={false}`）。
 *
 * ## 卡片几何 = 原型 `.card` / `.card-head` / `.card-pad`
 *
 * - 卡片 `border-radius: var(--radius)` = **12px** ⇒ `rounded-lg`（改造前是 `rounded-xl` = 16px）；
 * - 头部走共用原语 `CardHead`（`13px 16px` / 标题 13.5px·600 / 说明 11.5px）；
 * - 正文 `padding: 16px` ⇒ `p-4`（改造前是 `px-4 pt-3 pb-4 sm:px-5`）。
 */

import { useRef, useState, type ReactNode } from "react";
import { BarChart3, Download, Table2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CardHead } from "@/components/ui/card-head";
import { useLocale, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export interface ChartFrameProps {
  /** 已 i18n 的标题。 */
  title: string;
  /** 图注：**必须**由 `lib/chart-caption.ts` 产出。 */
  caption?: string;
  /** 中文 aria-label（看不了图的人拿到同样的信息）。 */
  ariaLabel: string;
  /** 图区（recharts 组件或自绘图）。 */
  children: ReactNode;
  /** 表视图兜底（图/表可互切，看到同一份数据）。 */
  tableFallback?: ReactNode;
  /** 是否提供导出按钮（纯 DOM 图无 `<svg>` 时设 `false`）。 */
  exportable?: boolean;
  /**
   * 导出 PNG 时附带的**时间范围**（调用方已本地化，如「近 7 天」）。
   *
   * 为什么不让本壳自己推导：图表数据可能按窗口切片、也可能是全时段 / 滚动跨度
   * （热力图、状态码环形），壳层拿不到这个口径，只能由调用方给。
   */
  exportRange?: string;
  className?: string;
}

/**
 * 导出时必须内联到克隆节点的绘制属性。
 *
 * `<svg>` 里的 `var(--color-*)` 只在文档上下文里解析（变量定义在 `:root`），
 * 序列化成独立图片后全部失效 —— 会得到黑图 / 丢色。
 */
const INLINE_PROPS = [
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "text-anchor",
  "dominant-baseline",
  "stop-color",
  "stop-opacity",
  "visibility",
] as const;

/** 把原 SVG 的**计算样式**逐节点写进克隆（属性优先于已移除的行内 `style`）。 */
function inlineSvgStyles(origin: SVGSVGElement, clone: SVGSVGElement): void {
  const sources = [origin, ...origin.querySelectorAll<SVGElement>("*")];
  const copies = [clone, ...clone.querySelectorAll<SVGElement>("*")];
  for (let index = 0; index < copies.length; index += 1) {
    const copy = copies[index];
    /* 行内 `style` 里可能仍是 `fill: var(--color-up)`：留着会盖掉下面的属性。 */
    copy.removeAttribute("style");
    const source = sources[index];
    if (!source) continue;
    const computed = window.getComputedStyle(source);
    for (const prop of INLINE_PROPS) {
      const value = computed.getPropertyValue(prop);
      if (value) copy.setAttribute(prop, value);
    }
  }
}

/** 把任意 CSS 颜色解析成画布可用的 `rgb(...)`（`oklch` 在旧 WebView 上可能不被接受）。 */
function resolveColor(value: string): string {
  if (!value) return value;
  const probe = document.createElement("span");
  probe.style.color = value;
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  document.body.appendChild(probe);
  const resolved = window.getComputedStyle(probe).color;
  probe.remove();
  return resolved || value;
}

interface ExportLegendItem {
  label: string;
  color: string;
}

/**
 * 收集**不在 `<svg>` 里**的图例与环形中心值。
 *
 * recharts 的图例与环形中心值是 HTML 覆盖层；只序列化 `<svg>` 会丢掉它们。
 * 组件通过 `data-export-*` 暴露同一份数据，这里按 DOM 顺序读回来。
 */
function collectExportExtras(root: HTMLElement): {
  legend: ExportLegendItem[];
  centerValue: string;
  centerLabel: string;
} {
  const legend = [...root.querySelectorAll<HTMLElement>("[data-export-legend-item]")]
    .map((item) => {
      const swatch = item.querySelector<HTMLElement>("[data-export-swatch]");
      return {
        label: (item.getAttribute("data-export-label") ?? item.textContent ?? "").trim(),
        /* 色块的实际颜色来自 ChartContainer 作用域内的 `--color-*`，必须读计算值。 */
        color: swatch
          ? window.getComputedStyle(swatch).backgroundColor
          : (item.getAttribute("data-export-color") ?? ""),
      };
    })
    .filter((item) => item.label.length > 0);
  const center = root.querySelector<HTMLElement>("[data-export-center]");
  return {
    legend,
    centerValue: center?.getAttribute("data-export-center")?.trim() ?? "",
    centerLabel: center?.getAttribute("data-export-center-sub")?.trim() ?? "",
  };
}

/** 按画布宽度折行（中英混排逐字符折，图注都是短句，不做词法分析）。 */
function wrapText(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (!paragraph) continue;
    let current = "";
    for (const char of paragraph) {
      const next = current + char;
      if (current && context.measureText(next).width > maxWidth) {
        lines.push(current);
        current = char;
      } else {
        current = next;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

export function ChartFrame({
  title,
  caption,
  ariaLabel,
  children,
  tableFallback,
  exportable = true,
  exportRange,
  className,
}: ChartFrameProps) {
  const t = useT();
  const locale = useLocale();
  const [mode, setMode] = useState<"chart" | "table">("chart");
  const bodyRef = useRef<HTMLDivElement>(null);

  /**
   * 把图区连同**标题 / 图注 / 时间范围 / 图例 / 中心值 / 导出时间**画成 PNG（2× 高清）。
   *
   * 只把 `<svg>` 序列化会丢掉 CSS 变量（黑图）、HTML 图例、环形中心值、文字元数据与
   * 不透明底。这里先内联样式，再在画布上补回这些内容。
   */
  function handleExport() {
    const root = bodyRef.current;
    const svg = root?.querySelector("svg");
    if (!root || !svg) return;

    const bodyRect = root.getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    /* 宽度取**图区容器**（环形图旁边/下方可能有 HTML 图例），SVG 按实际偏移放回去。 */
    const width = Math.max(1, Math.round(bodyRect.width));
    const svgWidth = Math.max(1, Math.round(svgRect.width));
    const svgHeight = Math.max(1, Math.round(svgRect.height));
    const offsetX = Math.round(svgRect.left - bodyRect.left);
    const offsetY = Math.round(svgRect.top - bodyRect.top);
    const extras = collectExportExtras(root);

    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute("width", String(svgWidth));
    clone.setAttribute("height", String(svgHeight));
    inlineSvgStyles(svg, clone);
    const xml = new XMLSerializer().serializeToString(clone);
    const svgUrl = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));

    /* 卡片底色 / 前景色取**当前主题**的计算值（`var(--card)` 是 oklch，画布不认原始变量）。 */
    const card = root.closest<HTMLElement>('[data-slot="card"]');
    const computed = window.getComputedStyle(card ?? document.body);
    const dark = document.documentElement.classList.contains("dark");
    const background =
      computed.backgroundColor && computed.backgroundColor !== "rgba(0, 0, 0, 0)"
        ? resolveColor(computed.backgroundColor)
        : dark
          ? "#0f172a"
          : "#ffffff";
    const foreground = resolveColor(computed.color) || (dark ? "#e5e7eb" : "#111827");
    const fontFamily = computed.fontFamily || "system-ui, sans-serif";

    const image = new Image();
    image.onerror = () => URL.revokeObjectURL(svgUrl);
    image.onload = () => {
      const scale = 2;
      const padding = 20;
      const titleSize = 15;
      const captionSize = 11;
      const lineHeight = 16;
      const legendLineHeight = 16;
      const measure = document.createElement("canvas").getContext("2d");
      if (!measure) {
        URL.revokeObjectURL(svgUrl);
        return;
      }
      measure.font = `${captionSize}px ${fontFamily}`;
      const captionLines = caption ? wrapText(measure, caption, width) : [];
      const rangeLine = exportRange
        ? t("wbStats.usage.chart.exportRange", { value: exportRange })
        : "";
      const exportedLine = t("wbStats.usage.chart.exportedAt", {
        value: new Date().toLocaleString(locale === "en" ? "en-US" : "zh-CN", {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        }),
      });

      /* HTML 图例按 10.5px 排；行宽 = 图区宽度，放不下就换行。 */
      measure.font = `10.5px ${fontFamily}`;
      const legendRows: ExportLegendItem[][] = [];
      let legendRow: ExportLegendItem[] = [];
      let legendRowWidth = 0;
      for (const item of extras.legend) {
        const itemWidth = 8 + 4 + measure.measureText(item.label).width + 12;
        if (legendRow.length > 0 && legendRowWidth + itemWidth > width) {
          legendRows.push(legendRow);
          legendRow = [];
          legendRowWidth = 0;
        }
        legendRow.push(item);
        legendRowWidth += itemWidth;
      }
      if (legendRow.length > 0) legendRows.push(legendRow);
      const legendHeight = legendRows.length * legendLineHeight + (legendRows.length > 0 ? 6 : 0);

      const captionTop = padding + titleSize + 6;
      const rangeTop = captionTop + captionLines.length * lineHeight + 2;
      const chartTop = rangeTop + (rangeLine ? lineHeight : 0) + 10;
      const chartHeight = offsetY + svgHeight;
      const legendTop = chartTop + chartHeight + 8;
      const footerTop = legendTop + legendHeight + 4;
      const totalHeight = footerTop + lineHeight + padding;

      const canvas = document.createElement("canvas");
      canvas.width = Math.round((width + padding * 2) * scale);
      canvas.height = Math.round(totalHeight * scale);
      const context = canvas.getContext("2d");
      if (!context) {
        URL.revokeObjectURL(svgUrl);
        return;
      }
      context.scale(scale, scale);
      context.textBaseline = "top";
      context.fillStyle = background;
      context.fillRect(0, 0, width + padding * 2, totalHeight);

      context.fillStyle = foreground;
      context.font = `600 ${titleSize}px ${fontFamily}`;
      context.fillText(title, padding, padding);
      context.globalAlpha = 0.68;
      context.font = `${captionSize}px ${fontFamily}`;
      captionLines.forEach((line, index) => {
        context.fillText(line, padding, captionTop + index * lineHeight);
      });
      if (rangeLine) {
        context.fillText(rangeLine, padding, rangeTop);
      }
      context.globalAlpha = 1;

      context.drawImage(image, padding + offsetX, chartTop + offsetY, svgWidth, svgHeight);

      /* 环形中心总量（HTML 覆盖层，不在 SVG 里）。 */
      if (extras.centerValue) {
        const centerX = padding + offsetX + svgWidth / 2;
        const centerY = chartTop + offsetY + svgHeight / 2;
        context.textAlign = "center";
        context.fillStyle = foreground;
        context.font = `600 13px ${fontFamily}`;
        context.fillText(extras.centerValue, centerX, centerY - 8);
        if (extras.centerLabel) {
          context.globalAlpha = 0.65;
          context.font = `10px ${fontFamily}`;
          context.fillText(extras.centerLabel, centerX, centerY + 7);
          context.globalAlpha = 1;
        }
        context.textAlign = "left";
      }

      /* HTML 图例的替身：色块 + 文案，与图表同宽。 */
      if (legendRows.length > 0) {
        context.font = `10.5px ${fontFamily}`;
        legendRows.forEach((row, rowIndex) => {
          let x = padding;
          const y = legendTop + rowIndex * legendLineHeight;
          for (const item of row) {
            context.fillStyle = item.color ? resolveColor(item.color) : foreground;
            context.fillRect(x, y + 3, 8, 8);
            context.fillStyle = foreground;
            context.fillText(item.label, x + 12, y);
            x += 12 + measure.measureText(item.label).width + 12;
          }
        });
      }

      context.globalAlpha = 0.55;
      context.fillStyle = foreground;
      context.font = `10px ${fontFamily}`;
      context.fillText(exportedLine, padding, footerTop);
      context.globalAlpha = 1;

      canvas.toBlob((png) => {
        if (!png) return;
        const link = document.createElement("a");
        link.href = URL.createObjectURL(png);
        const safe = (value: string) => value.replace(/[\\/:*?"<>|]+/g, "-").trim();
        link.download = `${safe(title)}${exportRange ? `-${safe(exportRange)}` : ""}-${new Date()
          .toISOString()
          .slice(0, 10)}.png`;
        link.click();
        URL.revokeObjectURL(link.href);
      });
      URL.revokeObjectURL(svgUrl);
    };
    image.src = svgUrl;
  }

  const showToggle = Boolean(tableFallback);

  return (
    <Card className={cn("min-w-0 gap-0 overflow-hidden rounded-lg py-0 shadow-none", className)}>
      <CardHead
        title={title}
        caption={caption}
        actions={
          <>
            {showToggle ? (
              <div
                className="flex gap-0.5 rounded-md bg-muted p-0.5"
                role="group"
                aria-label={t("wbStats.usage.chart.viewToggleAria")}
              >
                <button
                  type="button"
                  className={cn(
                    "cursor-pointer rounded-sm p-1.5 transition-colors",
                    mode === "chart"
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  aria-pressed={mode === "chart"}
                  aria-label={t("wbStats.usage.chart.chart")}
                  onClick={() => setMode("chart")}
                >
                  <BarChart3 className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={cn(
                    "cursor-pointer rounded-sm p-1.5 transition-colors",
                    mode === "table"
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  aria-pressed={mode === "table"}
                  aria-label={t("wbStats.usage.chart.table")}
                  onClick={() => setMode("table")}
                >
                  <Table2 className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            ) : null}
            {exportable && mode === "chart" ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="size-7 p-0 text-muted-foreground"
                onClick={handleExport}
                aria-label={t("wbStats.usage.chart.export")}
              >
                <Download className="size-3.5" />
              </Button>
            ) : null}
          </>
        }
      />
      <div className="min-w-0 p-4">
        {mode === "table" && tableFallback ? (
          tableFallback
        ) : (
          <div ref={bodyRef} role="img" aria-label={ariaLabel} className="min-w-0">
            {children}
          </div>
        )}
      </div>
    </Card>
  );
}
