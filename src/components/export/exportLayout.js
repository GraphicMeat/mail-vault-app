// The preview and its options side by side; in a window too narrow for the two (a phone, a slim
// export window) the options go under the preview and the whole panel scrolls.
export const EXPORT_BODY = 'flex flex-col gap-5 md:flex-row md:flex-1 md:min-h-80';
export const EXPORT_PREVIEW = 'min-w-0 flex flex-col h-96 shrink-0 md:h-auto md:shrink md:flex-1 md:min-h-0';
// `relative`: it holds the visually hidden inputs inside, which would scroll the dialog as well.
export const EXPORT_OPTIONS = 'relative min-w-0 md:w-80 md:shrink-0 md:overflow-y-auto';
