/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Icons codicons lack (#122), drawn as 16×16 SVG in codicon style: strokes in `currentColor`, so they follow the
 * theme like the codicons beside them. Built with DOM calls, not HTML strings. A `-off` variant is the same drawing
 * with a diagonal line through it, cut out of the drawing so the line stays readable.
 */

const SVG = 'http://www.w3.org/2000/svg';

type Shape = [tag: 'path' | 'circle', attrs: Record<string, string>];

const DRAWINGS: Record<string, Shape[]> = {
  /** A stick man walking: walkthroughs. */
  walk: [
    ['circle', { cx: '9', cy: '2.5', r: '1.5', fill: 'currentColor', stroke: 'none' }],
    // Body, arms (one forward, one back), legs (mid-stride).
    ['path', { d: 'M8.6 5 L7.6 9.5' }],
    ['path', { d: 'M8.4 6 L10.8 7.8 M8.4 6 L5.8 7.4' }],
    ['path', { d: 'M7.6 9.5 L10.2 11.6 L10.4 14.5 M7.6 9.5 L6.2 12 L4.2 13.8' }],
  ],
  /** A checklist: three ticked rows. Plans. */
  checklist: [
    ['path', { d: 'M1.8 3.6 L3 4.8 L5.2 2.4 M7 3.6 H14.2' }],
    ['path', { d: 'M1.8 8 L3 9.2 L5.2 6.8 M7 8 H14.2' }],
    ['path', { d: 'M1.8 12.4 L3 13.6 L5.2 11.2 M7 12.4 H14.2' }],
  ],
};

/** The diagonal of an `-off` icon. */
const SLASH = 'M2 2 L14 14';

/** Whether `id` names one of these icons (`walk`, `walk-off`, `checklist-off`, …), prefixed `sunbeam-`. */
export function isCustomIcon(id: string): boolean {
  return id.startsWith('sunbeam-') && drawing(id) !== undefined;
}

function drawing(id: string): Shape[] | undefined {
  return DRAWINGS[id.replace(/^sunbeam-/, '').replace(/-off$/, '')];
}

let masks = 0;

export function customIcon(id: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [name, value] of Object.entries({
    class: `custom-icon custom-icon-${id}`,
    viewBox: '0 0 16 16',
    width: '16',
    height: '16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.3',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    'data-icon': id,
  }))
    svg.setAttribute(name, value);
  const group = document.createElementNS(SVG, 'g');
  for (const [tag, attrs] of drawing(id) ?? []) {
    const el = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    group.append(el);
  }
  if (id.endsWith('-off')) {
    // A gap along the slash, so the line reads over the drawing.
    const maskId = `sunbeam-icon-mask-${++masks}`;
    const mask = document.createElementNS(SVG, 'mask');
    mask.setAttribute('id', maskId);
    const all = document.createElementNS(SVG, 'rect');
    for (const [name, value] of Object.entries({
      width: '16',
      height: '16',
      fill: 'white',
      stroke: 'none',
    }))
      all.setAttribute(name, value);
    const gap = document.createElementNS(SVG, 'path');
    for (const [name, value] of Object.entries({
      d: SLASH,
      stroke: 'black',
      'stroke-width': '3.6',
    }))
      gap.setAttribute(name, value);
    mask.append(all, gap);
    group.setAttribute('mask', `url(#${maskId})`);
    const slash = document.createElementNS(SVG, 'path');
    slash.setAttribute('d', SLASH);
    svg.append(mask, group, slash);
  } else {
    svg.append(group);
  }
  return svg;
}
