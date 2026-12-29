import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import chalk from 'chalk';
import {
  BLOOM_LINES,
  BLOOM_SECONDS,
  BLOOM_STYLES,
  createBloom,
  pickOther,
  type BloomCell,
  type BloomStyle,
} from './petals.js';
import { isFocusKeypress } from './focus.js';
import { glyphs } from './glyphs.js';
import { RAMP_END, RAMP_START } from './Splash.js';
import { theme, themeChalk } from './theme.js';

const FRAME_MS = 60;
// Muted sage, so the orchid petals stay the brightest thing on screen. Scenery, not a theme slot.
const GRASS_LIGHT = [0x8f, 0xb5, 0x8a];
const GRASS_DEEP = [0x4f, 0x7a, 0x55];

let lastStyle: BloomStyle | undefined;
let lastLine: string | undefined;

function paint({ ch, tone, shade }: BloomCell): string {
  if (tone === 'text') return themeChalk(theme.tool)(ch);
  // 16 colors downsample every one of these to white (see theme.ts).
  if (chalk.level < 2) return themeChalk(tone === 'grass' ? theme.success : theme.accent)(ch);
  const [from, to] = tone === 'grass' ? [GRASS_LIGHT, GRASS_DEEP] : [RAMP_START, RAMP_END];
  const [r, g, b] = from.map((c, k) => Math.round(c + (to[k] - c) * shade));
  return chalk.rgb(r, g, b)(ch);
}

export function Bloom({
  width,
  rows,
  onDone,
}: {
  width: number;
  rows: number;
  onDone: () => void;
}) {
  // Drawn once for its whole run: a resize mid-fall truncates the rows rather than reshuffling them.
  const [frameAt] = useState(() => {
    const fitting = BLOOM_LINES.filter(line => [...line].length <= width - 2);
    lastStyle = pickOther(BLOOM_STYLES, lastStyle);
    lastLine = pickOther(fitting.length > 0 ? fitting : BLOOM_LINES, lastLine);
    return createBloom({ width, rows, style: lastStyle, line: lastLine, flower: glyphs.brand });
  });
  const [began] = useState(() => performance.now());
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => {
      const t = (performance.now() - began) / 1000;
      if (t >= BLOOM_SECONDS) onDone();
      else setSeconds(t);
    }, FRAME_MS);
    return () => clearInterval(timer);
  }, [began, onDone]);
  // Any key ends it and still reaches the input box. A window losing focus is not a key.
  useInput(input => {
    if (!isFocusKeypress(input)) onDone();
  });
  return (
    <Box flexDirection="column">
      {frameAt(seconds).map((row, y) => (
        <Text key={y} wrap="truncate">
          {row.map(cell => (cell ? paint(cell) : ' ')).join('')}
        </Text>
      ))}
    </Box>
  );
}
