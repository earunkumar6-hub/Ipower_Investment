// Every photo is made smaller in the browser before it is uploaded (owner, 24 Dec 2026): scaled to a readable size and
// re-compressed, with nothing for staff to do. PDFs are sent as they are. Aadhaar / PAN copies keep their own 50 KB rule.

/** Longest side of a saved document or screenshot: small print stays readable. */
export const DOC_MAX_SIDE = 1600;
/** A customer photo is only shown as a face. */
export const FACE_MAX_SIDE = 800;
const QUALITY = 0.72;

/** The photo as a JPG, scaled to fit `maxSide`; null when the browser can't read it. */
export async function toJpeg(img: ImageBitmap, scale: number, quality: number): Promise<Blob | null> {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#fff"; // transparent PNG areas become white, not black
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((done) => canvas.toBlob(done, "image/jpeg", quality));
}

export const readImage = (file: File) => createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null); // phone photos stay upright

export const jpegName = (name: string) => `${name.replace(/\.[^.]+$/, "")}.jpg`;

/** The smaller of the file as picked and its compressed copy. Anything that isn't a picture comes back unchanged. */
export async function compressImage(file: File, maxSide = DOC_MAX_SIDE): Promise<File> {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return file;
  const img = await readImage(file);
  if (!img) return file; // unreadable: the server's own checks answer
  const blob = await toJpeg(img, Math.min(1, maxSide / Math.max(img.width, img.height)), QUALITY);
  img.close();
  return blob && blob.size < file.size ? new File([blob], jpegName(file.name), { type: "image/jpeg" }) : file;
}

/** Compresses the picture in `form`'s field `name`, if one was picked. */
export async function compressField(form: FormData, name: string, maxSide?: number) {
  const file = form.get(name);
  if (file instanceof File && file.size > 0) form.set(name, await compressImage(file, maxSide));
}
