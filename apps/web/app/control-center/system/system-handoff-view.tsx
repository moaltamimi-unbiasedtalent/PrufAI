import type { PlatformSystem } from "../control-api";
import { systemHandoffs } from "./system-handoff";
import css from "../control-center.module.css";

export function SystemHandoff({ system }: { system: PlatformSystem | null }) {
  return (
    <section className={css.card} aria-labelledby="operator-handoff-heading">
      <h2 id="operator-handoff-heading">Operator handoff</h2>
      <p>
        Read-only guidance. Runbooks are pinned to their reviewed source
        revision. They do not grant operational authority or close security or
        launch gates.
      </p>
      {systemHandoffs(system).map((handoff) => (
        <article key={handoff.id} aria-labelledby={`handoff-${handoff.id}`}>
          <h3 id={`handoff-${handoff.id}`}>{handoff.title}</h3>
          <dl>
            <dt>Measurement boundary</dt>
            <dd>{handoff.measurement}</dd>
            <dt>Next action within existing authority</dt>
            <dd>{handoff.nextAction}</dd>
            <dt>Escalation and privacy boundary</dt>
            <dd>{handoff.escalation}</dd>
          </dl>
          <p>
            <a href={handoff.runbook}>{handoff.runbookLabel}</a>
          </p>
        </article>
      ))}
    </section>
  );
}
