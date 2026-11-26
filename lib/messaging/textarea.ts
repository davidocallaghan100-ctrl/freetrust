export const MESSAGE_COMPOSER_MAX_HEIGHT = 180

export function resizeMessageTextarea(textarea: HTMLTextAreaElement): void {
  textarea.style.height = 'auto'
  const contentHeight = textarea.scrollHeight
  textarea.style.height = `${Math.min(contentHeight, MESSAGE_COMPOSER_MAX_HEIGHT)}px`
  textarea.style.overflowY = contentHeight > MESSAGE_COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden'
}
