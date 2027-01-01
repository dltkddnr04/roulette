/** Pick the higher WCAG contrast ratio for an opaque sRGB platform color. */
export function broadcastBadge(backgroundColor: `#${string}`) {
  const channel = (offset: number) => {
    const value = Number.parseInt(backgroundColor.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  const blackContrast = (luminance + 0.05) / 0.05;
  const whiteContrast = 1.05 / (luminance + 0.05);
  return { backgroundColor, color: blackContrast >= whiteContrast ? '#000' : '#fff' };
}
