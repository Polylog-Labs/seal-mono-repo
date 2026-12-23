import { t } from "../../../shared/i18n/core";
import "./margin.css";
import "./terminal.css";

function Block({
  width = "100%",
  height = 14,
}: {
  width?: string;
  height?: number;
}) {
  return (
    <span
      className="balance-skeleton"
      aria-hidden="true"
      style={{ width, height }}
    />
  );
}

function Rows({ count }: { count: number }) {
  return (
    <div className="margin-placeholder-rows">
      {Array.from({ length: count }, (_, i) => (
        <div className="margin-between" key={i}>
          <Block width={i % 2 ? "25%" : "34%"} />
          <Block width="22%" />
        </div>
      ))}
    </div>
  );
}

export function ChartSkeleton() {
  return (
    <div
      role="status"
      aria-label={t("Loading prices…")}
      className="margin-chart-skeleton"
    >
      <div className="margin-between">
        <Block width="38%" />
        <Block width="18%" />
      </div>
      <span aria-hidden="true" className="balance-skeleton" />
    </div>
  );
}

/** Render the same responsive panel grid for code loading and the first
 * block read. A background refresh leaves the active ticket mounted. */
export function MarketSkeleton({ loop }: { loop: boolean }) {
  const ticket = (
    <section className="margin-panel margin-ticket">
      <Block width="42%" height={loop ? 26 : 18} />
      {loop ? (
        <Block width="86%" height={33} />
      ) : (
        <>
          <Block height={40} />
          <Block width="70%" />
        </>
      )}
      <Block height={loop ? 50 : 39} />
      <div className="margin-amount">
        <Block width="23%" />
        <div className="margin-between">
          <Block width="37%" height={36} />
          <Block width="25%" height={36} />
        </div>
        <div className="margin-between">
          <Block width="21%" />
          <Block width="39%" />
        </div>
      </div>
      <div className="margin-placeholder-rows">
        <div className="margin-between">
          <Block width="22%" />
          <Block width="16%" height={22} />
        </div>
        <Block height={6} />
        <Block height={10} />
      </div>
      {!loop && <Rows count={5} />}
      <Block height={loop ? 48 : 43} />
      <Block width="65%" />
    </section>
  );
  const positions = (
    <section className="margin-panel margin-positions">
      <Block width="155px" height={18} />
      <Block width="38%" />
    </section>
  );
  return (
    <div
      className={"margin-page margin-loading" + (loop ? "" : " mt-page")}
      role="status"
      aria-label={t("Loading markets…")}
      aria-busy
    >
      {loop ? (
        <>
          <div className="margin-columns">
            {ticket}
            <section className="margin-panel margin-outlook">
              <Block width="40%" height={32} />
              <div className="margin-key">
                <Block width="77%" height={46} />
                <Block width="77%" height={46} />
              </div>
              <div className="margin-history">
                <ChartSkeleton />
              </div>
              <div className="margin-health">
                <Rows count={1} />
                <Block height={7} />
                <Block width="74%" />
              </div>
              <Rows count={6} />
              <Block height={30} />
            </section>
          </div>
          {positions}
        </>
      ) : (
        <div className="mt-terminal">
          <div className="mt-ticker">
            <div className="mt-market">
              <Block width="126px" height={42} />
              <Block width="126px" height={42} />
            </div>
            {[116, 94, 100, 70].map((w) => (
              <div key={w}>
                <Block width={w + "px"} />
                <Block width="72%" height={18} />
              </div>
            ))}
          </div>
          <div className="mt-layout">
            <div className="mt-data">
              <section className="mt-chart">
                <div className="mt-toolbar">
                  <Block width="32%" />
                </div>
                <ChartSkeleton />
              </section>
            </div>
            {ticket}
          </div>
          <div className="mt-bottom">
            <div className="mt-tabs">
              <Block width="144px" />
            </div>
            {positions}
          </div>
        </div>
      )}
    </div>
  );
}
