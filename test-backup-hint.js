// 口令提示功能快速验证
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backup, restore, getHint, checkPasswordStrength } from "./lib/backup.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testDir = path.join(__dirname, ".test-backup-hint");
const bookDir = path.join(testDir, "book");
const backupDir = path.join(testDir, "backups");

// 清理并创建测试目录
fs.rmSync(testDir, { recursive: true, force: true });
fs.mkdirSync(bookDir, { recursive: true });
fs.writeFileSync(path.join(bookDir, "test.md"), "# 测试内容\n这是一个测试文件。", "utf8");

console.log("=== 1. 测试口令强度检查 ===");
const weakPass = "123456";
const strongPass = "MyStr0ng!Pass@2024";
console.log(`弱口令 "${weakPass}"：`, checkPasswordStrength(weakPass));
console.log(`强口令 "${strongPass}"：`, checkPasswordStrength(strongPass));

console.log("\n=== 2. 测试 V2 格式备份（带提示） ===");
const r1 = backup(bookDir, {
  outDir: backupDir,
  passphrase: strongPass,
  hint: "我的第一只宠物名字",
  gzip: true,
  keep: 0
});
console.log("备份结果：", r1);

console.log("\n=== 3. 测试 getHint ===");
const hintResult = getHint(r1.file);
console.log("提示信息：", hintResult);

console.log("\n=== 4. 测试 V2 格式解密 ===");
const r2 = restore(bookDir, r1.file, {
  outDir: path.join(testDir, "restore1"),
  passphrase: strongPass
});
console.log("还原结果：", r2);

console.log("\n=== 5. 测试错误口令（应显示提示） ===");
const r3 = restore(bookDir, r1.file, {
  outDir: path.join(testDir, "restore2"),
  passphrase: "wrong-password"
});
console.log("错误口令结果：", r3);

console.log("\n=== 6. 测试 V1 格式兼容（无提示） ===");
const r4 = backup(bookDir, {
  outDir: backupDir,
  passphrase: strongPass,
  hint: "", // 空提示
  gzip: true,
  keep: 0
});
console.log("V1 兼容备份：", r4);

const hintV1 = getHint(r4.file);
console.log("V1 提示信息：", hintV1);

console.log("\n✅ 所有测试完成");
try { fs.rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
console.log("测试临时目录已清理");
