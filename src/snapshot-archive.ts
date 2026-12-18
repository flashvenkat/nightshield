import { Snapshot } from './snapshot.js';

const BLOCK = 512;

function octal(header: Buffer, offset: number, width: number, value: number): void {
  const text = value.toString(8);
  if (text.length > width - 1) throw new Error('Archive field exceeds limit');
  header.write(text.padStart(width - 1, '0') + '\0', offset, width, 'ascii');
}

/** Deterministic USTAR stream of regular files. It does not establish snapshot trust. */
export function snapshotArchive(snapshot: Snapshot): Buffer {
  if (!(snapshot instanceof Snapshot)) throw new Error('Snapshot required');
  const chunks: Buffer[] = [];
  for (const file of snapshot.files()) {
    const name = Buffer.from(file.path, 'utf8');
    // Limit paths to the USTAR name field rather than supporting ambiguous extensions.
    if (name.length > 100) throw new Error('Archive path exceeds limit');
    const header = Buffer.alloc(BLOCK);
    name.copy(header, 0);
    octal(header, 100, 8, file.executable ? 0o755 : 0o644);
    octal(header, 108, 8, 65534);
    octal(header, 116, 8, 65534);
    octal(header, 124, 12, file.content.byteLength);
    octal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    const checksum = sum.toString(8).padStart(6, '0');
    if (checksum.length !== 6) throw new Error('Archive checksum exceeds limit');
    header.write(`${checksum}\0 `, 148, 8, 'ascii');
    const content = Buffer.from(file.content);
    chunks.push(header, content);
    const padding = (BLOCK - (content.length % BLOCK)) % BLOCK;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}
