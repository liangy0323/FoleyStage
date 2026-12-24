import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';

const mainRoot = path.resolve(import.meta.dirname, '../..');
const repoRoot = path.resolve(mainRoot, '../..');
const assetsDir = path.join(repoRoot, 'resources', 'brand');
const rendererFavicon = path.join(repoRoot, 'apps/renderer/public/favicon.ico');

it('品牌图标原稿、1024px 透明 PNG、Windows 多尺寸 ICO 与网页 favicon 完整有效', () => {
  const svgPath = path.join(assetsDir, 'foleystage.svg');
  const pngPath = path.join(assetsDir, 'foleystage.png');
  const icoPath = path.join(assetsDir, 'foleystage.ico');

  for (const filePath of [svgPath, pngPath, icoPath, rendererFavicon]) {
    assert.equal(existsSync(filePath), true, `缺少图标文件：${filePath}`);
  }

  const png = readFileSync(pngPath);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 1024);
  assert.equal(png.readUInt32BE(20), 1024);

  for (const candidate of [icoPath, rendererFavicon]) {
    const ico = readFileSync(candidate);
    assert.equal(ico.readUInt16LE(0), 0);
    assert.equal(ico.readUInt16LE(2), 1);
    assert.ok(ico.readUInt16LE(4) >= 6, 'ICO 应包含多档尺寸帧');
  }
});

it('主进程 electron-builder 打包图标与 extraResources 均指向真实文件', () => {
  const pkg = JSON.parse(readFileSync(path.join(mainRoot, 'package.json'), 'utf8'));
  assert.ok(pkg.build, 'apps/main/package.json 应配置 electron-builder 的 build 字段');
  assert.equal(pkg.build.appId, 'com.foleystage.app');

  for (const rel of [pkg.build.icon, pkg.build.win?.icon, pkg.build.mac?.icon, pkg.build.linux?.icon]) {
    assert.ok(typeof rel === 'string' && rel.length > 0);
    assert.equal(path.dirname(path.resolve(mainRoot, rel)), assetsDir);
    assert.equal(existsSync(path.resolve(mainRoot, rel)), true, `打包图标路径不存在：${rel}`);
  }
  for (const file of ['foleystage.png', 'foleystage.ico']) {
    const resource = pkg.build.extraResources.find((entry) => entry.to === 'brand/' + file);
    assert.ok(resource);
    assert.equal(path.resolve(mainRoot, resource.from), path.join(assetsDir, file));
  }
  for (const resource of pkg.build.extraResources) {
    assert.equal(
      existsSync(path.resolve(mainRoot, resource.from)),
      true,
      `extraResources 源路径不存在：${resource.from} -> ${resource.to}`
    );
  }
  const builtinRes = pkg.build.extraResources.find((entry) => entry.to === 'assets');
  assert.ok(builtinRes, 'extraResources 应包含内置音效/配乐资源目录 assets');
  assert.equal(existsSync(path.resolve(mainRoot, builtinRes.from, 'manifest.json')), true, '缺少内置资源 manifest.json');
  assert.equal(existsSync(path.join(mainRoot, 'dist/main.js')), true, '缺少主进程构建产物 dist/main.js');
  assert.equal(existsSync(path.join(mainRoot, 'dist/agent/worker.js')), true, '缺少执行子进程产物 dist/agent/worker.js');
  assert.equal(existsSync(path.join(mainRoot, 'database/schema.sql')), true, '缺少数据库结构脚本 database/schema.sql');
});
