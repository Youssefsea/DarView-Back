import { execSync } from 'child_process';

export default async function setup() {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL =
    'postgresql://darview:darview@127.0.0.1:55432/darview_test?schema=public';
  process.env.JWT_SECRET = 'test-secret';
  process.env.UPLOAD_DIR = 'uploads-test';
  execSync('npx prisma migrate deploy', {
    stdio: 'inherit',
    env: { ...process.env },
  });
}
