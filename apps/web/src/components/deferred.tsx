import {
  lazy,
  Suspense,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { PendingContent } from "./PendingContent";
import { say } from "../../../shared/i18n/core";

/** Keep loading local to a pane/dialog instead of hiding the whole account. */
export function deferred<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  label: string,
  fallback?: (props: P) => ReactNode,
) {
  let promise: ReturnType<typeof load> | undefined;
  let loaded: ComponentType<P> | undefined;
  const preload = () =>
    (promise ??= load().then(
      (module) => {
        loaded = module.default;
        return module;
      },
      (error) => {
        promise = undefined;
        throw error;
      },
    ));
  const Component = lazy(preload) as ComponentType<P>;
  function Deferred(props: P) {
    // A hover-preloaded pane should render on its first visit without suspending
    // for React.lazy's otherwise still-pending initialization microtask.
    // Keep the chosen component identity for this mount so resolving a lazy
    // import cannot reset a form when its parent next renders.
    const [Render] = useState(() => loaded ?? Component);
    return (
      <Suspense
        fallback={
          <PendingContent label={say(label)}>
            {fallback?.(props)}
          </PendingContent>
        }
      >
        <Render {...props} />
      </Suspense>
    );
  }
  return Object.assign(Deferred, { preload });
}
