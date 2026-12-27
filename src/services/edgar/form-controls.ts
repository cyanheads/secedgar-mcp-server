/**
 * @fileoverview Prints the state of a form's boxes, buttons, and fields, which SEC's renderings of
 * structured forms draw outside their text: the `img` and `input` formatters of the filing conversion.
 * @module services/edgar/form-controls
 */

import type { FormatCallback } from 'html-to-text';

/**
 * The four images SEC's stylesheets draw a box or button with, at the root of sec.gov (#368). The
 * path is the same on every form, while the `alt` text differs ("Checkbox checked", "radio button
 * unchecked", "Long is not checked"). Form MA's disclosure pages write its second slash as an
 * encoded backslash. A filer's own image has a relative name, so it never matches.
 */
const CONTROL_IMAGE = /^\/Images(?:\/|%5C)(?:box|radio)-(checked|unchecked)\.jpg$/;

const mark = (ticked: boolean) => (ticked ? '[x]' : '[ ]');

/** Print `text` where the control stands, a space either side, exempt from a heading's uppercasing. */
function print(builder: Parameters<FormatCallback>[2], text: string): void {
  builder.addInline(` ${text} `, { noWordTransform: true });
}

/**
 * The `img` formatter: `[x]` or `[ ]` for a box or button SEC drew as an image, nothing for any
 * other image, whatever its `alt` says.
 */
export const formatImage: FormatCallback = (elem, _walk, builder) => {
  const state = CONTROL_IMAGE.exec(elem.attribs?.src ?? '')?.[1];
  if (state) print(builder, mark(state === 'checked'));
};

/**
 * The `input` formatter: `[x]` or `[ ]` for a checkbox or radio button, as Form 25-NSE draws them,
 * and the value of a text field, where Form MA puts most of its answers. Every other type, a hidden
 * one included, prints nothing.
 */
export const formatInput: FormatCallback = (elem, _walk, builder) => {
  const { checked, type = 'text', value } = elem.attribs ?? {};
  const kind = type.toLowerCase();
  if (kind === 'checkbox' || kind === 'radio') print(builder, mark(checked !== undefined));
  else if (kind === 'text' && value) print(builder, value);
};
