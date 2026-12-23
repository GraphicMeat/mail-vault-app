import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'

// A touch screen keeps :hover on the last thing tapped. Every hover look, Tailwind's and ours, is
// built for devices that hover; a hover that reveals a control stays for everyone, as a tap is then
// the only way to see it.
const reveals = ({ prop, value }) => /^(visibility|display|pointer-events)$/.test(prop) || (prop === 'opacity' && value.trim() === '1')
export const hoverNeedsAPointer = () => ({
  postcssPlugin: 'hover-needs-a-pointer',
  OnceExit(root, { AtRule }) {
    root.walkRules(/:hover/, (rule) => {
      for (let at = rule.parent; at; at = at.parent) if (at.type === 'atrule' && /hover/.test(at.params)) return
      if (rule.nodes.some((node) => node.type === 'decl' && reveals(node))) return
      const hover = rule.selectors.filter((selector) => selector.includes(':hover'))
      const media = new AtRule({ name: 'media', params: '(hover: hover)' })
      const rest = rule.selectors.filter((selector) => !hover.includes(selector))
      media.append(rule.clone({ selectors: hover }))
      if (rest.length) {
        rule.after(media)
        rule.selectors = rest
      } else rule.replaceWith(media)
    })
  },
})

export default { plugins: [tailwindcss(), autoprefixer(), hoverNeedsAPointer()] }
