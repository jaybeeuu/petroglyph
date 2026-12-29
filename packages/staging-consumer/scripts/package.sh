#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OUTPUT="$PACKAGE_DIR/lambda.zip"

echo "Building @petroglyph/staging-consumer..."
pnpm build

echo "Zipping to $OUTPUT..."
rm -f "$OUTPUT"
python3 -c "
import zipfile, os, sys
package_dir = sys.argv[1]
output = sys.argv[2]
with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as zf:
    zf.write(os.path.join(package_dir, 'dist', 'lambda.js'), 'dist/lambda.js')
    zf.write(os.path.join(package_dir, 'dist', 'dispatch-lambda.js'), 'dist/dispatch-lambda.js')
    zf.write(os.path.join(package_dir, 'dist', 'profile-purge-lambda.js'), 'dist/profile-purge-lambda.js')
    zf.write(os.path.join(package_dir, 'dist', 'profile-purge-worker-lambda.js'), 'dist/profile-purge-worker-lambda.js')
    zf.write(os.path.join(package_dir, 'dist', 'stuck-purge-alarm-lambda.js'), 'dist/stuck-purge-alarm-lambda.js')
    zf.write(os.path.join(package_dir, 'package.json'), 'package.json')
" "$PACKAGE_DIR" "$OUTPUT"

echo "Done: $OUTPUT"