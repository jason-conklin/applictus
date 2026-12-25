const fs = require('fs');
const path = require('path');

const rootDir = path.join(__dirname, '..', '..');
const webDir = path.join(rootDir, 'web');
const publicDir = path.join(rootDir, 'public');

const files = [
  { src: 'home.html', dest: 'index.html' },
  { src: '404.html', dest: '404.html' },
  { src: 'animation.html', dest: 'animation.html' },
  { src: 'testing.html', dest: 'testing.html' },
  { src: 'testing-light.html', dest: 'testing-light.html' },
  { src: 'index.html', dest: path.join('app', 'index.html') },
  { src: 'app.js', dest: 'app.js' },
  { src: 'animated-background.js', dest: 'animated-background.js' },
  { src: 'styles.css', dest: 'styles.css' },
  { src: 'favicon.ico', dest: 'favicon.ico' },
  { src: 'favicon.png', dest: 'favicon.png' },
  { src: 'Applictus_logo.png', dest: 'Applictus_logo.png' },
  { src: 'applictus_setup_sc1.png', dest: 'applictus_setup_sc1.png' },
  { src: 'applictus_setup_sc2.png', dest: 'applictus_setup_sc2.png' },
  { src: 'applictus_setup_sc3.png', dest: 'applictus_setup_sc3.png' },
  { src: 'applictus_setup_sc3.5.png', dest: 'applictus_setup_sc3.5.png' },
  { src: 'applictus_setup_sc4.png', dest: 'applictus_setup_sc4.png' },
  { src: 'applictus_setup_sc5.png', dest: 'applictus_setup_sc5.png' },
  { src: 'applictus_setup_sc6.png', dest: 'applictus_setup_sc6.png' }
];

const directories = [
  { src: 'blog', dest: 'blog' },
  { src: 'landing', dest: 'landing' },
  { src: 'privacy', dest: 'privacy' },
  { src: 'terms', dest: 'terms' },
  { src: 'contact', dest: 'contact' }
];

fs.mkdirSync(publicDir, { recursive: true });

let copied = 0;
let skipped = 0;

for (const file of files) {
  const src = path.join(webDir, file.src);
  const dest = path.join(publicDir, file.dest);
  if (!fs.existsSync(src)) {
    skipped += 1;
    continue;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  copied += 1;
}

for (const directory of directories) {
  const src = path.join(webDir, directory.src);
  const dest = path.join(publicDir, directory.dest);
  if (!fs.existsSync(src)) {
    skipped += 1;
    continue;
  }
  fs.cpSync(src, dest, { recursive: true });
  copied += 1;
}

// eslint-disable-next-line no-console
console.log(`[copy:web] copied ${copied} file(s), skipped ${skipped} missing file(s).`);
