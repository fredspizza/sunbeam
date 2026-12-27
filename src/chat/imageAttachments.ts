/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Checks for images attached in the composer (#59); the webview checks too, but it is untrusted input. */
import { base64Bytes } from '../model/images';
import {
  IMAGE_TYPES_NOTICE,
  imageTooLargeNotice,
  isBase64,
  isImageMime,
  MAX_IMAGE_BASE64,
  MAX_IMAGES,
  NO_IMAGES_NOTICE,
  TOO_MANY_IMAGES_NOTICE,
} from './webview/images';

/** Images of a queued prompt that were not put back into the composer, and why (the first problem). */
export function imagesNotRestoredNotice(names: readonly string[], reason: string): string {
  const which =
    names.length === 1 ? `${names[0] ?? 'An image'} was` : `${names.length} images were`;
  return `${which} not put back: ${reason}`;
}

/** Why an image cannot be attached, or undefined when it can. */
export function imageAttachmentProblem(image: {
  acceptsImages: boolean;
  /** Images already attached to the prompt. */
  imageCount: number;
  mimeType: string;
  data: string;
}): string | undefined {
  if (!image.acceptsImages) return NO_IMAGES_NOTICE;
  if (image.imageCount >= MAX_IMAGES) return TOO_MANY_IMAGES_NOTICE;
  if (!isImageMime(image.mimeType)) return IMAGE_TYPES_NOTICE;
  if (image.data === '' || !isBase64(image.data)) return 'The image could not be read.';
  // The API limits the base64 size, which is what `data` is.
  return image.data.length > MAX_IMAGE_BASE64
    ? imageTooLargeNotice('The image', base64Bytes(image.data))
    : undefined;
}
