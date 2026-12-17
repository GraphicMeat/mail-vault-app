// Review-only Babel visitor. Keep the desktop and production demo JSX intact.
// Rewrite JSX tags only, never email HTML, CSS selectors, or DOM queries.
const controls = new Set([
  'button',
  'a',
  'input',
  'textarea',
  'select',
  'form',
  'details',
  'table',
  'tbody',
  'td',
]);

export function reviewElements({ types: t }) {
  return {
    visitor: {
      Program: {
        enter(path, state) {
          const file = state.filename || '';
          if (
            (state.opts.mobile && file.includes('/src/mobile/')) ||
            /\/src\/((components|features)\/.*|App|demo\/DemoShell)\.jsx$/.test(file)
          ) {
            state.review = path.scope.generateUidIdentifier('review');
            state.used = false;
          }
        },
        exit(path, state) {
          if (!state.used) return;
          path.unshiftContainer(
            'body',
            t.importDeclaration(
              [t.importNamespaceSpecifier(state.review)],
              t.stringLiteral('@review/elements'),
            ),
          );
        },
      },
      JSXElement(path, state) {
        if (!state.review) return;
        const { openingElement: opening, closingElement: closing } = path.node;
        let name = opening.name.name;
        const role = opening.attributes.find((a) => a.name?.name === 'role');
        const animated =
          opening.name.object?.name === 'motion' && opening.name.property.name === 'div';
        const css = opening.attributes.find((a) => a.name?.name === 'className')?.value?.value;
        if (css === 'mv-toast') {
          name = 'notice';
        } else if (css === 'folder-tabs-scroll' || css === 'mv-folder-tabs') {
          name = 'folderStrip';
        } else if (name === 'tr' && path.parentPath.node.openingElement?.name?.name !== 'thead') {
          name = 'tableRow';
        } else if (
          name === 'div' &&
          state.filename.endsWith('/TimeCapsuleSettings.jsx') &&
          path.node.children.filter((c) => c.openingElement?.name?.name === 'label').length === 3
        ) {
          name = 'radioGroup';
        } else if (
          name === 'label' &&
          path.node.children.some(
            (c) =>
              c.openingElement?.name?.name === 'input' &&
              c.openingElement.attributes.some(
                (a) => a.name?.name === 'type' && a.value?.value === 'checkbox',
              ),
          )
        ) {
          name = 'checkLabel';
        } else if (
          animated &&
          role &&
          (role.value?.value === 'dialog' || state.filename.endsWith('/ui/Dialog.jsx'))
        ) {
          name = 'animatedDialog';
        } else if (name === 'section' && role?.value?.value === 'dialog') {
          name = 'dialog';
        } else if (
          name === 'div' &&
          role?.value?.value === 'group' &&
          ['settings-segments', 'account-settings-choice-group', 'view-choice-group'].includes(
            opening.attributes.find((a) => a.name?.name === 'className')?.value?.value,
          )
        ) {
          name = 'segments';
        } else if (name === 'div' && role?.value?.value === 'menu') {
          name = 'actionMenu';
        } else if (name === 'div' && role?.value?.value === 'radiogroup') {
          name = 'radioGroup';
          // Only short, horizontal choices. Leave language lists, plans and cards alone.
          if (
            /\/(AccountModal|FocusTimerButton|ComposeOpenMode|LogsView|UnsubscribeView|ExportFormatTabs)\.jsx$/.test(
              state.filename,
            )
          ) {
            opening.attributes.push(
              t.jsxAttribute(t.jsxIdentifier('data-review-segments'), t.stringLiteral('')),
            );
          }
        } else if (name === 'div' && role?.value?.value === 'button') {
          name = 'pressable';
        } else if (name === 'div' && role?.value?.value === 'progressbar') {
          name = 'progress';
        } else if (name === 'div' && ['dialog', 'alertdialog'].includes(role?.value?.value)) {
          name = 'panel';
        } else if (name === 'div' && role?.value?.value === 'toolbar') {
          name = 'toolbar';
        } else if (!controls.has(name)) return;
        // A ref-backed select is a mount point for the app's searchable picker.
        if (name === 'select' && opening.attributes.some((a) => a.name?.name === 'ref')) return;
        const tag = () =>
          t.jsxMemberExpression(t.jsxIdentifier(state.review.name), t.jsxIdentifier(name));
        opening.name = tag();
        if (closing) closing.name = tag();
        state.used = true;
      },
    },
  };
}
