import('./lib/core.js').then(m => {
  const p = m.ALL_PATCHES;
  console.log('=== PATCHES INTEGRITY CHECK ===\n');

  // 1. 检查每个补丁的必要字段
  const errors = [];
  const warnings = [];

  /* 补丁有两种写法，core.js 的 patchReplacements() 负责把它们统一成 `{pattern, replace}` 列表：
       · replacements: [{ pattern, replace }, …]            —— 老写法，逐条各自替换
       · patterns: [needle, …] + replace: '...'              —— 新写法，同一个替换串配多根针
     这里按同一规则归一化后再校验，否则 7 条新写法补丁会被误报成"缺 replacements"，
     检查恒红 → 没人看 → 真的缺字段也没人发现。 */
  const isNeedle = (v) => (typeof v === 'string' && v !== '') || v instanceof RegExp;
  const normalize = (patch) => {
    if (Array.isArray(patch.replacements)) {
      return { shape: 'replacements', list: patch.replacements };
    }
    if (patch.patterns !== undefined) {
      const patterns = Array.isArray(patch.patterns) ? patch.patterns : null;
      return {
        shape: 'patterns',
        list: patterns === null ? null : patterns.map((pat) => ({ pattern: pat, replace: patch.replace })),
      };
    }
    return { shape: 'none', list: null };
  };

  let replacementsShape = 0;
  let patternsShape = 0;
  p.forEach((patch, idx) => {
    const label = `[id:${patch && patch.id !== undefined ? patch.id : idx}]`;
    if (typeof patch.id !== 'number' || !Number.isInteger(patch.id) || patch.id < 0) errors.push(`[${idx}] missing/invalid id`);
    if (!patch.name) errors.push(`${label} missing name`);
    const hasFile = (typeof patch.file === 'string' && patch.file !== '')
      || (Array.isArray(patch.file) && patch.file.length > 0)
      || (typeof patch.files === 'string' && patch.files !== '')
      || (Array.isArray(patch.files) && patch.files.length > 0);
    if (!hasFile) errors.push(`${label} missing file/files`);

    const { shape, list } = normalize(patch);
    if (shape === 'replacements') {
      replacementsShape += 1;
      if (patch.patterns !== undefined) {
        warnings.push(`${label} 同时写了 replacements 与 patterns：core.js 只认 replacements，patterns 会被忽略`);
      }
    } else if (shape === 'patterns') {
      patternsShape += 1;
      if (patch.replacements !== undefined) {
        warnings.push(`${label} replacements 不是数组：core.js 会退回 patterns 写法`);
      }
    }
    if (list === null || list.length === 0) {
      errors.push(`${label} missing/invalid ${shape === 'patterns' ? 'patterns' : 'replacements'}`);
      return;
    }
    list.forEach((r, ridx) => {
      const rlabel = `${label} ${shape}[${ridx}]`;
      if (!r || typeof r !== 'object') { errors.push(`${rlabel} 不是对象`); return; }
      if (!isNeedle(r.pattern)) errors.push(`${rlabel} missing pattern`);
      if (typeof r.replace !== 'string') errors.push(`${rlabel} missing replace`);
    });
  });

  if (errors.length > 0) {
    console.log('❌ ERRORS:');
    errors.forEach(e => console.log('  ' + e));
    process.exit(1);
  } else {
    console.log('✅ All patches have required fields');
  }

  // 2. 检查 ID 重复
  const ids = p.map(x => x.id);
  const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (duplicates.length > 0) {
    console.log('❌ Duplicate IDs:', [...new Set(duplicates)]);
    process.exit(1);
  } else {
    console.log('✅ No duplicate IDs');
  }

  // 3. 检查 markers 是否与 skipIfMarked 配对
  const noMarkers = p.filter(x => !x.markers || x.markers.length === 0);
  const withSkip = noMarkers.filter(x => x.skipIfMarked);
  if (withSkip.length > 0) {
    console.log('⚠️  skipIfMarked but no markers:', withSkip.map(x => x.id));
  } else {
    console.log('✅ All skipIfMarked patches have markers');
  }

  // 4. 检查关键补丁 55/100/101/102
  const critical = [55, 100, 101, 102];
  critical.forEach(id => {
    const patch = p.find(x => x.id === id);
    if (!patch) {
      console.log(`❌ Critical patch ${id} not found`);
      process.exit(1);
    }
    console.log(`✅ Patch ${id}: ${patch.name} (${patch.file || patch.files})`);
  });

  console.log('\n📊 Summary:');
  console.log('  Total patches:', p.length);
  console.log('  Required (optional:false):', p.filter(x => !x.optional).length);
  console.log('  Optional (optional:true):', p.filter(x => x.optional).length);
  console.log('  Shape replacements[]:', replacementsShape);
  console.log('  Shape patterns[] + replace:', patternsShape);
  if (warnings.length > 0) {
    console.log('\n⚠️  WARNINGS:');
    warnings.forEach(w => console.log('  ' + w));
  }

  console.log('\n✅ All checks passed. Plugin can proceed.');
}).catch(e => {
  console.error('❌ Error:', e.message);
  process.exit(1);
});
