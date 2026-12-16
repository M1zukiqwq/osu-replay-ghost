import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
execFileSync(python, [join(import.meta.dirname, 'make_fixtures.py')], { stdio: 'inherit' });
