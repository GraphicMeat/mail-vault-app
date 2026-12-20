// A known, fictional hotel card. Render a real attachment so the tester can
// open it and compare its printed words with the demo recognition result.
let card;
const lines = [];
export function recognizeHotelCard() {
  return { supported: true, lines };
}

export function hotelCard() {
  if (card) return card;
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 920;
  canvas.height = 520;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#f9f4e8';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#44665e';
  ctx.lineWidth = 2;
  ctx.strokeRect(22, 22, 876, 476);
  ctx.textAlign = 'center';
  // Use the rendered glyph bounds for the preview’s selectable text layer.
  const printLine = (text, baseline, recognized = text) => {
    ctx.fillText(text, 460, baseline);
    const metrics = ctx.measureText(text);
    lines.push({
      text: recognized,
      x: (460 - metrics.width / 2) / canvas.width,
      y: (baseline - metrics.actualBoundingBoxAscent) / canvas.height,
      w: metrics.width / canvas.width,
      h: (metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent) / canvas.height,
    });
  };
  ctx.fillStyle = '#18493c';
  ctx.font = 'bold 25px system-ui';
  printLine('H A R B O U R   H O U S E', 92, 'Harbour House');
  ctx.font = 'italic 86px Georgia, serif';
  printLine('Marigold Suite', 246);
  ctx.fillStyle = '#ae6533';
  ctx.fillRect(418, 286, 84, 3);
  ctx.fillStyle = '#18493c';
  ctx.font = '32px system-ui';
  printLine('Room 204   ·   Second floor', 357);
  ctx.font = '24px system-ui';
  printLine('Check-in from 15:00', 432);
  const content = canvas.toDataURL('image/png').split(',')[1];
  card = {
    filename: 'room-card.png',
    contentType: 'image/png',
    content,
    size: atob(content).length,
    demoRecognizedText: lines.map((line) => line.text).join(' '),
  };
  return card;
}
