import { observeResize } from "~/lib/observeResize";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

function InboxDecisionSlot({ children }: { children: ReactNode }) {
  const slot = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const present = children !== undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserve the measured slot when its request leaves the projection
  useLayoutEffect(() => {
    const element = slot.current;
    const body = content.current;
    if (!element || !body || !present) return;
    const measure = () => {
      element.style.setProperty("--inbox-slot-height", `${body.getBoundingClientRect().height}px`);
    };
    measure();
    return observeResize(body, measure);
  }, [present]);

  return (
    <div
      ref={slot}
      className={present ? undefined : "min-h-(--inbox-slot-height)"}
      aria-hidden={!present || undefined}
    >
      {present && <div ref={content}>{children}</div>}
    </div>
  );
}

/** Retains vacated rows until the list refills or unmounts so controls stay in place. */
export function InboxDecisionSlots({
  entries,
}: {
  entries: ReadonlyArray<readonly [key: string, content: ReactNode]>;
}) {
  const empty = entries.length === 0;
  const [slots, setSlots] = useState(() => ({ keys: entries.map(([key]) => key), empty }));
  const keys = slots.empty && !empty ? [] : slots.keys;
  const current = new Map(entries);
  const previous = new Set(keys);
  const additions = entries.flatMap(([key]) => (previous.has(key) ? [] : [key]));
  const order = [...keys, ...additions];
  if (empty !== slots.empty || additions.length > 0) setSlots({ keys: order, empty });

  return order.map((key) => <InboxDecisionSlot key={key}>{current.get(key)}</InboxDecisionSlot>);
}
