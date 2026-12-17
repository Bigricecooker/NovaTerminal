const { app } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { once } = require('node:events')
const { sftpFixture } = require('../test-results/sftp-fixture.cjs')

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const deadline = setTimeout(() => { console.error('Remote ops smoke timed out'); app.exit(1) }, 60_000)
app.once('quit', () => clearTimeout(deadline))

app.once('browser-window-created', (_event, window) => {
  window.webContents.once('did-finish-load', async () => {
    const evaluate = (source) => window.webContents.executeJavaScript(source)
    const wait = async (source) => {
      const until = Date.now() + 12_000
      while (!(await evaluate(source))) {
        if (Date.now() >= until) throw new Error(`Timed out: ${source}`)
        await delay(30)
      }
    }
    const click = (text) => evaluate(`(() => { const button = Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === ${JSON.stringify(text)}); if (!button) throw new Error('Missing button: ' + ${JSON.stringify(text)}); button.click(); })()`)
    const clickLabel = (label) => evaluate(`(() => { const button = document.querySelector('button[aria-label=' + ${JSON.stringify(JSON.stringify(label))} + ']'); if (!button) throw new Error('Missing button label: ' + ${JSON.stringify(label)}); button.click(); })()`)

    let remote
    try {
      await fs.mkdir(path.join(__dirname, '../test-results'), { recursive: true })
      remote = await sftpFixture()
      let metricsCalls = 0
      const alivePids = new Set([1, 4200, 4201])
      remote.setExecHandler((command) => {
        if (command.includes('NOVA_BEGIN')) return { code: 125 }
        if (command.includes('__NOVA_SECTION__:')) {
          metricsCalls += 1
          const p = '__NOVA_SECTION__:'
          const active = 1000 + metricsCalls * 300
          const idle = 8500 + metricsCalls * 500
          return [
            `${p}UNAME`, 'Linux', '6.8.0-generic', 'x86_64', 'demo-host',
            `${p}UPTIME`, '93784 180000',
            `${p}LOADAVG`, '0.35 0.25 0.15 1/120 4201',
            `${p}STAT`, `cpu ${active} 0 500 ${idle} 0 0 0 0`,
            `${p}MEMINFO`, 'MemTotal: 8388608 kB\nMemAvailable: 4194304 kB\nSwapTotal: 1048576 kB\nSwapFree: 524288 kB\n',
            `${p}DF`, [
              'Filesystem 1024-blocks Used Available Capacity Mounted on',
              '/dev/sda1 104857600 41943040 62914560 40% /',
              '/dev/sdb1 209715200 136314880 73400320 65% /data',
            ].join('\n'),
            `${p}NET`, [
              'Inter-| Receive | Transmit',
              ' face |bytes p e d f fr c m|bytes p',
              `  eth0: ${100_000 + metricsCalls * 102_400} 2 0 0 0 0 0 0 ${50_000 + metricsCalls * 51_200} 2`,
            ].join('\n'),
          ].join('\n')
        }
        if (command.includes('for f in /proc/')) return '12345678-abcd-1234-1234-123456789abc\n1 1\n4200 9007199254740993\n4201 99\n999 98\n888 97\n777 96\n'
        if (command.includes('echo EXTENDED')) {
          const rows = ['EXTENDED']
          if (alivePids.has(1)) rows.push('1 0 root 0.0 0.1 10240 Ss 1-00:00:00 /sbin/init')
          if (alivePids.has(4200)) rows.push('4200 1 app 32.5 2.4 262144 Rl 00:08:12 /usr/bin/node worker.js --port 8080')
          if (alivePids.has(4201)) rows.push('4201 1 root 4.2 5.8 524288 S 00:03:00 /usr/bin/python3 api.py')
          return rows.join('\n')
        }
        if (command.includes("kill -TERM 4200'")) {
          alivePids.delete(4200)
          return { stdout: '', code: 0 }
        }
        if (command.includes("kill -KILL 4201'")) {
          return { stderr: 'kill: (4201) - Operation not permitted\n', code: 1 }
        }
        return { stderr: 'unexpected command', code: 1 }
      })

      await wait('Boolean(document.querySelector(\'button[aria-label="添加连接"]\'))')
      assert.ok(window.isVisible() && !window.isMinimized())
      assert.equal(window.webContents.getLastWebPreferences().sandbox, true)

      await evaluate('window.__events = []; window.novaTerminal.onEvent(e => window.__events.push(e)); document.querySelector(\'button[aria-label="添加连接"]\').click()')
      await wait('Boolean(document.querySelector(\'[role="dialog"] form\'))')
      await evaluate(`(() => { const form = document.querySelector('[role="dialog"] form'); form.elements.name.value = '监控测试'; form.elements.host.value = '127.0.0.1'; form.elements.port.value = '${remote.port}'; form.elements.username.value = 'test'; form.elements.password.value = 'temporary'; form.requestSubmit(form.querySelector('button[value="connect"]')); })()`)
      await wait('document.body.innerText.includes("信任并连接")')
      await click('信任并连接')
      await wait('window.__events.some(e => e.message?.type === "ready")')

      // Open monitor panel and wait for baseline + second sample to populate CPU & sparkline.
      await click('监控')
      const monitorPanel = 'aside[aria-label="系统监控 · 监控测试"]'
      await wait(`document.querySelector(${JSON.stringify(monitorPanel)})?.textContent.includes("demo-host")`)
      await wait(`document.querySelector(${JSON.stringify(monitorPanel)})?.textContent.includes("37.5%")`)
      await wait(`document.querySelector(${JSON.stringify(monitorPanel)})?.textContent.includes("/data")`)
      await fs.writeFile(path.join(__dirname, '../test-results/remote-monitor-light.png'), (await window.webContents.capturePage()).toPNG())

      // Terminal remains interactive while monitor panel is open.
      await evaluate('document.querySelector(".xterm-helper-textarea").focus()')
      window.webContents.sendInputEvent({ type: 'char', keyCode: 'z' })
      await wait('window.__events.some(e => e.message?.type === "output" && e.message.data === "z")')

      // Pause monitor polling and verify no extra samples arrive while paused.
      await clickLabel('暂停定时刷新')
      await wait(`document.querySelector(${JSON.stringify(monitorPanel)})?.textContent.includes("已暂停自动刷新")`)
      const callsWhilePaused = metricsCalls
      await delay(3_300)
      assert.equal(metricsCalls, callsWhilePaused, 'Paused monitor must not poll')
      await clickLabel('恢复定时刷新')
      await wait(`document.querySelector(${JSON.stringify(monitorPanel)})?.textContent.includes("每 3 秒自动刷新")`)

      // Switch to a new local tab and verify background monitor stops polling.
      await clickLabel('新建本地终端')
      await delay(200)
      const callsWhileBackground = metricsCalls
      await delay(3_400)
      assert.equal(metricsCalls, callsWhileBackground, 'Background SSH tab monitor must stop polling')

      // Switch back to SSH tab (Radix Tabs activates on mousedown/pointerdown) and open Process Manager.
      await evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(t => t.textContent.includes('监控测试'))
        if (!tab) throw new Error('Missing SSH tab')
        tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
        tab.click()
      })()`)
      await wait(`Boolean(document.querySelector(${JSON.stringify(monitorPanel)}))`)
      await click('进程')
      const processPanel = 'aside[aria-label="进程管理 · 监控测试"]'
      await wait(`!document.querySelector(${JSON.stringify(monitorPanel)}) && document.querySelector(${JSON.stringify(processPanel)})?.textContent.includes("worker.js")`)
      assert.equal(await evaluate(`document.querySelector('button[aria-label="结束进程 1"]')?.disabled`), true, 'PID 1 must remain protected')
      assert.equal(await evaluate(`document.querySelector('button[aria-label="强制结束进程 1"]')?.disabled`), true, 'PID 1 SIGKILL must remain protected')

      // Verify search filter and sort by memory.
      await evaluate(`(() => {
        const input = document.querySelector(${JSON.stringify(processPanel)}).querySelector('input[aria-label="筛选进程"]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'api.py')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await wait(`!document.querySelector(${JSON.stringify(processPanel)})?.textContent.includes("worker.js") && document.querySelector(${JSON.stringify(processPanel)})?.textContent.includes("api.py")`)
      await evaluate(`(() => {
        const input = document.querySelector(${JSON.stringify(processPanel)}).querySelector('input[aria-label="筛选进程"]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await wait(`document.querySelector(${JSON.stringify(processPanel)})?.textContent.includes("worker.js")`)

      // Confirm terminating PID 4200 and capture dialog screenshot.
      await clickLabel('结束进程 4200')
      await wait('Boolean(document.querySelector(\'[role="alertdialog"]\'))')
      await wait(`document.querySelector(${JSON.stringify(processPanel)})?.textContent.includes("确认操作期间已暂停刷新")`)
      await fs.writeFile(path.join(__dirname, '../test-results/remote-process-dialog.png'), (await window.webContents.capturePage()).toPNG())
      await click('确认结束')
      await wait(`!document.querySelector('[role="alertdialog"]') && !document.querySelector(${JSON.stringify(processPanel)})?.textContent.includes("worker.js")`)
      await wait(`document.querySelector(${JSON.stringify(processPanel)})?.textContent.includes("已向进程 4200 发送 SIGTERM")`)

      // Verify permission error feedback for SIGKILL on PID 4201.
      await clickLabel('强制结束进程 4201')
      await wait('Boolean(document.querySelector(\'[role="alertdialog"]\'))')
      await click('确认强杀')
      await wait(`document.querySelector(${JSON.stringify(processPanel)})?.querySelector('[role="alert"]')?.textContent.includes("权限不足")`)

      // Switch to dark theme and small window size and capture screenshot + assert no horizontal overflow.
      await evaluate(`document.querySelector('button[aria-label="切换深色主题"]')?.click()`)
      await wait('document.documentElement.classList.contains("dark")')
      window.setSize(760, 600)
      await delay(250)
      assert.ok(await evaluate(`document.querySelector(${JSON.stringify(processPanel)}).getBoundingClientRect().right <= innerWidth`))
      await fs.writeFile(path.join(__dirname, '../test-results/remote-process-dark-small.png'), (await window.webContents.capturePage()).toPNG())

      // Switch to SFTP panel (mutually exclusive).
      await click('文件传输')
      await wait(`!document.querySelector(${JSON.stringify(processPanel)}) && Boolean(document.querySelector('aside[aria-label="文件传输 · 监控测试"]'))`)

      // Cleanly close active sessions so window closes without confirmation modal.
      await evaluate('for (const id of new Set(window.__events.map(e => e.id))) window.novaTerminal.close(id)')
      await delay(200)
      await remote.close()
      remote = undefined
      console.log('Desktop smoke passed: remote monitor, background pause, process filter/signal/permission feedback, mutual drawer and small dark layout verified')
      const closed = once(window, 'closed')
      window.close()
      await closed
      app.quit()
    } catch (error) {
      console.error(error)
      if (!window.isDestroyed()) {
        await fs.mkdir(path.join(__dirname, '../test-results'), { recursive: true })
        await fs.writeFile(path.join(__dirname, '../test-results/remote-ops-failure.png'), (await window.webContents.capturePage()).toPNG())
      }
      await remote?.close().catch(() => {})
      app.exit(1)
    }
  })
})

if (process.env.NOVA_TEST_PROFILE) app.setPath('userData', process.env.NOVA_TEST_PROFILE)
require(process.argv[2] || '../out/electron/main.cjs')
