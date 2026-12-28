(() => {
  'use strict';
  const label = role => role === 'lead' ? '领导' : role === 'worker' ? 'W1' : 'W' + String(role).slice(7);
  const phases = { active: '用户接管', reconciling: '接管核对中', requested: '等待当前回合后接管' };
  class ManualPanel {
    constructor(status) {
      this.status = status;
    }
    show(value, running) {
      const control = value?.state === 'released' ? null : value;
      const banner = document.getElementById('manual-banner');
      banner.hidden = !control;
      let text = '';
      if (control) {
        const unknown = control.state === 'active' && Object.hasOwn(control, 'nativeRef') && !control.nativeRef?.id;
        const detail = unknown ? '原生身份未确认，输入仍锁定；请停止并核对。' : control.state === 'active' ?
          '自动发送已暂停；完成后从 ⋯ 菜单核对并恢复编排。' : '当前输入尚未交还编排。';
        text = `${phases[control.state] || '等待接管'} · ${label(control.role)}。${detail}`;
      }
      banner.textContent = text;
      for (const role of ['lead', 'worker']) document.getElementById('manual-' + role).disabled = !running || Boolean(control);
      document.getElementById('manual-resume').disabled = !running || control?.state !== 'active';
      if (control) this.status(phases[control.state] || '等待接管', 'warn');
      return control;
    }
  }
  window.createManualPanel = status => new ManualPanel(status);
})();
