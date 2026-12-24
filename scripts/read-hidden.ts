/** Reads a password at the terminal without showing it (or the whole of piped input), so no shell history keeps it. */
export function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) {
      // Piped input: the whole of stdin is the password.
      let data = '';
      input.setEncoding('utf8');
      input.on('data', (chunk) => (data += chunk));
      input.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      input.on('error', reject);
      return;
    }
    process.stdout.write(prompt);
    let value = '';
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const onData = (char: string) => {
      for (const c of char) {
        if (c === '\u0003') {
          input.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        } else if (c === '\r' || c === '\n') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        } else if (c === '\u007f' || c === '\b') {
          value = [...value].slice(0, -1).join('');
        } else {
          value += c;
        }
      }
    };
    input.on('data', onData);
  });
}
