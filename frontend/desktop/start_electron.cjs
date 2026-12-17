const { spawn } = require('child_process');
const path = require('path');

const electronBinary = require('electron');
const extraArgs = process.argv.slice(2);
const hardwareGl = process.env.SDE_DESKTOP_HARDWARE_GL === '1';
const linuxCompanionArgs =
  process.platform === 'linux' && process.env.DISPLAY
    ? [
        '--ozone-platform=x11',
        ...(hardwareGl
          ? []
          : [
              '--use-gl=angle',
              '--use-angle=swiftshader',
              '--enable-unsafe-swiftshader',
            ]),
        '--enable-transparent-visuals',
        '--enable-features=WebRTCPipeWireCapturer',
      ]
    : [];

const child = spawn(
  electronBinary,
  [path.join(__dirname, '..'), ...linuxCompanionArgs, ...extraArgs],
  {
    stdio: 'inherit',
  }
);

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
