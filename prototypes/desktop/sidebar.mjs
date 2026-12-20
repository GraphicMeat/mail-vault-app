// Only the browser preview adds reset and Test center controls.
export default {
  name: 'desktop-sidebar',
  enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('/src/components/Sidebar.jsx')) return;
    const slot = '\n      {errorModal}';
    if (!code.includes(slot)) this.error('The sidebar footer changed.');
    return (
      "import { DemoControls } from '../../prototypes/desktop/DemoControls.jsx';\n" +
      code.replace(slot, '\n      <DemoControls />' + slot)
    );
  },
};
