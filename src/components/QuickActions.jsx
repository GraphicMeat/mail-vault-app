// Desktop's quick actions: the saved configuration (settings, mail and view stores) around the
// presentational wheel, menu and inline bar in QuickActionsWheel.jsx. That file reaches no store,
// service or desktop i18n, because the phone renders it too (src/mobile/quickActions/); this one
// hands it the desktop's translator and re-exports what other desktop modules import from here.
import React, { useEffect } from "react";
import { useQuickActionConfiguration } from "../hooks/useQuickActionConfiguration";
import { useT } from "../i18n/index.js";
import { SettingsViewProvider } from "./settings/views/viewContext";
import { QuickActionsConfigured } from "./QuickActionsWheel";
import { Sheet } from "../ui/mail/Sheet";
import { registerPopoverLayer } from "../hooks/useDialogA11y";

export {
  CATEGORY_WHEEL,
  QuickActionWheelInPlace,
  radialContentPosition,
  wedgeClip,
} from "./QuickActionsWheel";

// Every menu trigger, on every surface and platform, opens the one mail sheet. A layer of its own:
// Escape closes it, not the Settings dialog it may sit over.
function ActionSheet({ onClose, ...rest }) {
  useEffect(() => registerPopoverLayer(onClose), [onClose]);
  return <Sheet onClose={onClose} {...rest} />;
}

export function QuickActions(
  { surface = "row", config, scope, descriptors = [], ...rest },
) {
  const t = useT();
  const wheel = config
    ? (
      <QuickActionsConfigured
        surface={surface}
        config={config}
        descriptors={descriptors}
        MenuSheet={ActionSheet}
        {...rest}
      />
    )
    : (
      <StoredQuickActions
        surface={surface}
        scope={scope}
        descriptors={descriptors}
        {...rest}
      />
    );
  return <SettingsViewProvider t={t}>{wheel}</SettingsViewProvider>;
}

function StoredQuickActions({ surface, scope, descriptors, ...rest }) {
  const resolved = useQuickActionConfiguration(surface, scope);
  return (
    <QuickActionsConfigured
      surface={surface}
      config={resolved.config}
      descriptors={descriptors}
      MenuSheet={ActionSheet}
      {...rest}
    />
  );
}
