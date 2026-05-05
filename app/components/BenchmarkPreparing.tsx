import { useEffect, useState } from "react";

interface Preparation {
  stage: "idle" | "generating" | "uploading" | "ready";
  totalChunks: number;
  generatedChunks: number;
  uploadedChunks: number;
  estimatedTotalBytes: number;
  uploadedBytes: number;
  message?: string;
  startedAt: number;
  finishedAt?: number;
}

interface BenchmarkPreparingProps {
  productCount: number;
  variantsPerProduct: number;
  preparation: Preparation;
  /** True when server has a benchmark but prep hasn't started yet. */
  initializing?: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/**
 * Pre-race loader shown while we generate + upload JSONL chunks for the bulk
 * path. For very large benchmarks (500k products = ~1.5GB of JSONL split
 * across ~18 files), prep can take tens of seconds - without this, the UI
 * would just look frozen.
 */
export function BenchmarkPreparing({
  productCount,
  variantsPerProduct,
  preparation,
  initializing = false,
}: BenchmarkPreparingProps) {
  // Local clock so the "Elapsed" line keeps updating even between polls -
  // gives a second signal that the process is alive.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, []);

  const elapsedSec = ((now - preparation.startedAt) / 1000).toFixed(1);

  const firstWaveCount = Math.min(5, preparation.totalChunks);
  const firstWaveReady = Math.min(preparation.uploadedChunks, firstWaveCount);
  const firstWavePercent = firstWaveCount > 0
    ? Math.round((firstWaveReady / firstWaveCount) * 100)
    : 0;
  const bytesPercent = preparation.estimatedTotalBytes > 0
    ? Math.min(
        100,
        Math.round((preparation.uploadedBytes / preparation.estimatedTotalBytes) * 100),
      )
    : 0;

  const stageLabel = (() => {
    if (initializing) return "Initializing\u2026";
    if (preparation.stage === "idle") return "Queued\u2026";
    if (preparation.stage === "generating") return "Generating product data\u2026";
    if (preparation.stage === "uploading") return "Uploading JSONL to Shopify\u2026";
    return "Starting bulk operations\u2026";
  })();

  const detail = preparation.message
    ?? (initializing
      ? "Planning chunks"
      : `Chunk ${Math.max(preparation.uploadedChunks, preparation.generatedChunks)} of ${preparation.totalChunks}`);

  return (
    <s-section heading="Preparing benchmark">
      <s-stack direction="block" gap="base">
        <s-paragraph>
          Generating and uploading JSONL files for{" "}
          <s-text type="strong">{productCount.toLocaleString()} products</s-text>{" "}
          ({variantsPerProduct} variant{variantsPerProduct === 1 ? "" : "s"} each).
          Large benchmarks are split into multiple bulk operations — each
          file targets ~95 MB to stay safely under Shopify's 100 MB
          per-operation cap.
        </s-paragraph>

        {/* Inline spinner - matches the nuke page so we never depend on the
            Polaris s-spinner web component, which occasionally freezes mid
            animation. */}
        <style>{`
          @keyframes bench-prep-rotate { to { transform: rotate(360deg); } }
          .bench-prep-spinner {
            width: 22px;
            height: 22px;
            border: 2px solid rgba(0, 0, 0, 0.15);
            border-top-color: rgb(46, 46, 46);
            border-radius: 50%;
            animation: bench-prep-rotate 0.8s linear infinite;
            flex-shrink: 0;
          }
          .bench-prep-bar {
            height: 8px;
            width: 100%;
            background: rgba(0, 0, 0, 0.08);
            border-radius: 4px;
            overflow: hidden;
          }
          .bench-prep-bar-fill {
            height: 100%;
            background: rgb(46, 46, 46);
            transition: width 0.3s ease-out;
          }
        `}</style>

        <s-box padding="base" background="subdued" border-radius="base">
          <s-stack direction="inline" gap="base" align-items="center">
            <div className="bench-prep-spinner" role="progressbar" aria-label="Preparing" />
            <div style={{ flex: 1, minWidth: 0 }}>
              <s-stack direction="block" gap="small-100">
                <s-text type="strong">{stageLabel}</s-text>
                <s-text color="subdued">{detail}</s-text>
              </s-stack>
            </div>
          </s-stack>
        </s-box>

        <div>
          <s-stack direction="inline" gap="base" align-items="center">
            <div style={{ flex: 1 }}>
              <s-text type="strong">First wave ready to race</s-text>
            </div>
            <s-text color="subdued">
              {firstWaveReady} / {firstWaveCount} chunks ({firstWavePercent}%)
            </s-text>
          </s-stack>
          <div
            className="bench-prep-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={firstWavePercent}
            style={{ marginTop: 6 }}
          >
            <div className="bench-prep-bar-fill" style={{ width: `${firstWavePercent}%` }} />
          </div>
          <s-text color="subdued">
            The benchmark clock starts as soon as these are uploaded and
            Shopify accepts the first bulk operations.
          </s-text>
        </div>

        {preparation.totalChunks > 5 && (
          <div>
            <s-stack direction="inline" gap="base" align-items="center">
              <div style={{ flex: 1 }}>
                <s-text type="strong">Queued for after</s-text>
              </div>
              <s-text color="subdued">
                {preparation.totalChunks - 5} chunk
                {preparation.totalChunks - 5 === 1 ? "" : "s"} waiting ·{" "}
                {formatBytes(preparation.uploadedBytes)} / {formatBytes(preparation.estimatedTotalBytes)} estimated ({bytesPercent}%)
              </s-text>
            </s-stack>
            <div
              className="bench-prep-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={bytesPercent}
              style={{ marginTop: 6 }}
            >
              <div
                className="bench-prep-bar-fill"
                style={{ width: `${bytesPercent}%` }}
              />
            </div>
            <s-text color="subdued">
              Extra chunks will be generated and uploaded automatically as the
              first five operations complete - no need to wait for everything up front.
            </s-text>
          </div>
        )}

        <s-text color="subdued">Elapsed: {elapsedSec}s</s-text>
      </s-stack>
    </s-section>
  );
}
