// Every preset palette's sixteen desk tokens, per theme, as src/styles (tokens.css, palettes.css)
// define them: the custom editor's "Start from…" copies one exactly. customPalette.test.js holds
// this table to the stylesheet, so a palette change there fails until it is made here too.
export const PALETTE_TOKENS = Object.freeze({
  indigo: {
    dark: { 'bg': '#0a0a12', 'surface': '#15151f', 'surface-hover': '#1e1e2c', 'border': '#2e2e45', 'border-strong': '#5f5f8a', 'input-bg': '#0a0a12', 'text': '#e8e8ef', 'text-muted': '#a0a0b6', 'accent': '#6366f1', 'accent-text': '#a5b4fc', 'accent-fill': '#4f46e5', 'accent-hover': '#5d53dc', 'accent-tint': '#262759', 'text-on-tint': '#c9c9d8', 'row-selected': '#33334a', 'row-related': '#24242f' },
    light: { 'bg': '#f6f7fb', 'surface': '#ffffff', 'surface-hover': '#eceef6', 'border': '#dfe3ee', 'border-strong': '#7f88a6', 'input-bg': '#ffffff', 'text': '#1a1a2e', 'text-muted': '#5c5c73', 'accent': '#4f46e5', 'accent-text': '#4338ca', 'accent-fill': '#4f46e5', 'accent-hover': '#4338ca', 'accent-tint': '#d5d3f9', 'text-on-tint': '#4a4a63', 'row-selected': '#d3d7e2', 'row-related': '#e6e8f0' },
  },
  graphite: {
    dark: { 'bg': '#121313', 'surface': '#1b1d1c', 'surface-hover': '#252826', 'border': '#373b38', 'border-strong': '#747b75', 'input-bg': '#151716', 'text': '#edece7', 'text-muted': '#a3aaa4', 'accent': '#9b8ade', 'accent-text': '#cebefa', 'accent-fill': '#6351a8', 'accent-hover': '#705eb5', 'accent-tint': '#39304e', 'text-on-tint': '#c9c9d8', 'row-selected': '#343c37', 'row-related': '#292e2b' },
    light: { 'bg': '#f4f3ee', 'surface': '#fffefa', 'surface-hover': '#eaece5', 'border': '#d8dcd3', 'border-strong': '#7c847d', 'input-bg': '#fffefa', 'text': '#252c27', 'text-muted': '#566057', 'accent': '#7160b6', 'accent-text': '#5a4597', 'accent-fill': '#6351a8', 'accent-hover': '#53428f', 'accent-tint': '#e3dcf1', 'text-on-tint': '#4a4a63', 'row-selected': '#d7ddd3', 'row-related': '#e7ebe2' },
  },
  teal: {
    dark: { 'bg': '#0a1517', 'surface': '#111f22', 'surface-hover': '#19292d', 'border': '#26393d', 'border-strong': '#5d8590', 'input-bg': '#0d191c', 'text': '#e6f1f2', 'text-muted': '#9db5b9', 'accent': '#2fb0c0', 'accent-text': '#86dfe9', 'accent-fill': '#0b6f80', 'accent-hover': '#0d7d90', 'accent-tint': '#0f3a45', 'text-on-tint': '#c7dadd', 'row-selected': '#25393d', 'row-related': '#1b2c30' },
    light: { 'bg': '#f4f1e8', 'surface': '#fffdf8', 'surface-hover': '#ebe7db', 'border': '#dbd7c9', 'border-strong': '#7a8a86', 'input-bg': '#fffdf8', 'text': '#14282b', 'text-muted': '#52666a', 'accent': '#0b7384', 'accent-text': '#08596b', 'accent-fill': '#07535c', 'accent-hover': '#064048', 'accent-tint': '#c9e3ee', 'text-on-tint': '#3f5559', 'row-selected': '#dfe2d6', 'row-related': '#e9e8dc' },
  },
  mono: {
    dark: { 'bg': '#111111', 'surface': '#1a1a1a', 'surface-hover': '#242424', 'border': '#323232', 'border-strong': '#707070', 'input-bg': '#141414', 'text': '#ececec', 'text-muted': '#a6a6a6', 'accent': '#9a9a9a', 'accent-text': '#e2e2e2', 'accent-fill': '#4d4d4d', 'accent-hover': '#5a5a5a', 'accent-tint': '#2e2e2e', 'text-on-tint': '#d0d0d0', 'row-selected': '#333333', 'row-related': '#242424' },
    light: { 'bg': '#f3f3f3', 'surface': '#ffffff', 'surface-hover': '#ececec', 'border': '#dcdcdc', 'border-strong': '#7a7a7a', 'input-bg': '#ffffff', 'text': '#1d1d1d', 'text-muted': '#5c5c5c', 'accent': '#5e5e5e', 'accent-text': '#3a3a3a', 'accent-fill': '#3d3d3d', 'accent-hover': '#2a2a2a', 'accent-tint': '#e2e2e2', 'text-on-tint': '#4a4a4a', 'row-selected': '#dedede', 'row-related': '#ebebeb' },
  },
  slate: {
    dark: { 'bg': '#101317', 'surface': '#191d23', 'surface-hover': '#22272f', 'border': '#303741', 'border-strong': '#6a7585', 'input-bg': '#13171c', 'text': '#e6e9ee', 'text-muted': '#9fa8b5', 'accent': '#8593a6', 'accent-text': '#c5cdd8', 'accent-fill': '#4a5668', 'accent-hover': '#566377', 'accent-tint': '#2a313c', 'text-on-tint': '#cbd2dc', 'row-selected': '#2f3641', 'row-related': '#22272f' },
    light: { 'bg': '#f1f3f5', 'surface': '#fcfdfe', 'surface-hover': '#e8ebef', 'border': '#d6dbe1', 'border-strong': '#76808d', 'input-bg': '#fcfdfe', 'text': '#1e242c', 'text-muted': '#56606c', 'accent': '#5f6b7b', 'accent-text': '#465260', 'accent-fill': '#465260', 'accent-hover': '#36404c', 'accent-tint': '#dfe4ea', 'text-on-tint': '#47505b', 'row-selected': '#d9dee5', 'row-related': '#e7eaee' },
  },
  stone: {
    dark: { 'bg': '#141311', 'surface': '#1d1b19', 'surface-hover': '#272522', 'border': '#383531', 'border-strong': '#78726a', 'input-bg': '#171614', 'text': '#ece8e2', 'text-muted': '#aaa39a', 'accent': '#a39582', 'accent-text': '#d6cbbb', 'accent-fill': '#635848', 'accent-hover': '#716555', 'accent-tint': '#342e27', 'text-on-tint': '#d6cec3', 'row-selected': '#36322d', 'row-related': '#272522' },
    light: { 'bg': '#f3f1ed', 'surface': '#fcfbf8', 'surface-hover': '#ebe8e2', 'border': '#dcd7cf', 'border-strong': '#81796f', 'input-bg': '#fcfbf8', 'text': '#2a2622', 'text-muted': '#615a52', 'accent': '#7a6b59', 'accent-text': '#5d5143', 'accent-fill': '#5d5143', 'accent-hover': '#4a4035', 'accent-tint': '#e7e0d5', 'text-on-tint': '#544a40', 'row-selected': '#e0dbd2', 'row-related': '#ece9e3' },
  },
  sage: {
    dark: { 'bg': '#121411', 'surface': '#1b1e1a', 'surface-hover': '#242823', 'border': '#343a32', 'border-strong': '#727c6d', 'input-bg': '#151714', 'text': '#e7ebe4', 'text-muted': '#a2aa9d', 'accent': '#97a184', 'accent-text': '#cdd4bf', 'accent-fill': '#555e48', 'accent-hover': '#626c53', 'accent-tint': '#2f3428', 'text-on-tint': '#d0d6c8', 'row-selected': '#323830', 'row-related': '#242823' },
    light: { 'bg': '#f2f3ef', 'surface': '#fcfdfa', 'surface-hover': '#e9ebe4', 'border': '#d8dcd1', 'border-strong': '#7a8172', 'input-bg': '#fcfdfa', 'text': '#232820', 'text-muted': '#5a6153', 'accent': '#6a7356', 'accent-text': '#4f5741', 'accent-fill': '#4f5741', 'accent-hover': '#3e4533', 'accent-tint': '#e3e6d8', 'text-on-tint': '#4a5040', 'row-selected': '#dce0d4', 'row-related': '#e9ebe3' },
  },
  clay: {
    dark: { 'bg': '#151312', 'surface': '#1f1b1a', 'surface-hover': '#292423', 'border': '#3b3431', 'border-strong': '#80716b', 'input-bg': '#181514', 'text': '#eee7e4', 'text-muted': '#ada09b', 'accent': '#b08c7e', 'accent-text': '#dfc4b8', 'accent-fill': '#734f42', 'accent-hover': '#825b4d', 'accent-tint': '#3b2c27', 'text-on-tint': '#e0d0c9', 'row-selected': '#3a3230', 'row-related': '#292423' },
    light: { 'bg': '#f5f1ef', 'surface': '#fdfbfa', 'surface-hover': '#eee7e3', 'border': '#e0d6d1', 'border-strong': '#877570', 'input-bg': '#fdfbfa', 'text': '#2c2321', 'text-muted': '#66564f', 'accent': '#92675a', 'accent-text': '#764f42', 'accent-fill': '#734f42', 'accent-hover': '#5e3f34', 'accent-tint': '#efdfd8', 'text-on-tint': '#5e4a43', 'row-selected': '#e6dcd7', 'row-related': '#efe9e5' },
  },
  blue: {
    dark: {'bg': '#0b1525', 'surface': '#101f34', 'surface-hover': '#182e49', 'border': '#293e58', 'border-strong': '#7189a7', 'input-bg': '#0d192a', 'text': '#eaf3ff', 'text-muted': '#afc3da', 'accent': '#68c1ff', 'accent-text': '#acdaff', 'accent-fill': '#0956a9', 'accent-hover': '#1065be', 'accent-tint': '#164e69', 'text-on-tint': '#d9f1ff', 'row-selected': '#1e3958', 'row-related': '#172b43'},
    light: {'bg': '#f0f6ff', 'surface': '#ffffff', 'surface-hover': '#eaf4ff', 'border': '#d3e1f2', 'border-strong': '#657d9b', 'input-bg': '#ffffff', 'text': '#112b50', 'text-muted': '#405776', 'accent': '#086ca5', 'accent-text': '#084683', 'accent-fill': '#0956a9', 'accent-hover': '#064287', 'accent-tint': '#e2f4ff', 'text-on-tint': '#083e72', 'row-selected': '#d9ecff', 'row-related': '#eaf5ff'},
  },
});
