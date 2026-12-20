// A review link can start in full-screen mode. Native navigation starts split.
export default {
  name: 'desktop-duo',
  enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('/src/ui/mail/DuoBar.jsx')) return;
    const slot = 'const [wide, setWide] = useState(false);';
    if (!code.includes(slot)) this.error('The foldable reader state changed.');
    return code.replace(slot, "const [wide, setWide] = useState(() => new URLSearchParams(location.search).get('reader') === 'full');");
  },
};
