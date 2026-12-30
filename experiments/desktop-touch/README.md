# 复用屏幕共享的虚拟触屏

网页已接入 Apple 触点能力协商和输入报告。这里提供复用生产编码器的离线测试和独立的 AppKit 验证窗口。网络对端是否接受扩展和应用实际收到的触点需要分别验证。

## 两种能力需要分开验证

在 macOS 27.3.1 的单虚拟显示器环境中，屏幕共享连接期间，`hidutil list` 列出的 V-Virtual Touch Display 编号与主显示器的 CGDirectDisplayID 一致。AppKit 报告该显示器有多点触摸能力。断开后显示器还在，触屏服务消失，标志恢复为 false。统一日志显示 ScreensharingAgent 在会话开始和结束时激活、撤销该服务。可按[只读检查说明](../../docs/observability.md#远程触摸的验收边界)复核。

[HIDVirtualDevice](https://developer.apple.com/documentation/corehid/hidvirtualdevice) 的输入报告方法用于自己创建的设备。系统的 HID 服务出现在列表中，不能据此认定另一个进程可以接管它。也不能根据显示器的触摸标志判断当前网络会话支持多点输入。

## 离线实验

依据 [Marionette 的互操作记录](https://github.com/TuringSoftware/Marionette/blob/854290c3f68b9f6e46e73fc097eb10842d10f0ac/Docs/protocol/apple-screen-sharing.md#touches-0x26)，Apple 屏幕共享可以在支持该功能的会话中接收触点。此扩展没有公开的 Apple 兼容性承诺。触控客户端在对端声明 Apple 003.889 且用户选择优先原生时，回应同一版本。登录仍由 noVNC 完成，成功后才请求扩展 ClientInit，检查 ServerInit 控制标志和输入消息位。该实现仅针对触摸输入，未实现完整的 Apple 专有协议栈。若对端只返回标准 ServerInit 则无法使用原生触摸。单屏标识和尺寸由本机助手通过当前屏幕共享虚拟触屏和 CoreGraphics 核对，避免重连后沿用旧的触摸能力。

运行 `node --test experiments/desktop-touch/frames.test.mjs`。测试覆盖多指编号稳定性、坐标、抬起、全部取消和数量边界。测试数据按第三方协议描述和实测坐标构造。测试用显示器编号是虚构值。

用已安装的 Playwright 运行浏览器模拟器。分别设置 APPLE_TOUCH 为 native、restricted 和 plain，覆盖协商成功、权限不足和标准响应。

```sh
TOUCH_ONLY=1 APPLE_TOUCH=native node scripts/check-desktop.mjs
```

## 实机验证

在 Mac 的登录桌面运行 `swift experiments/desktop-touch/CheckTouch.swift`。测试窗只接收自身视图的手势，不记录手势坐标或键盘内容。五分钟自动退出。连接后等待几秒，在远程桌面选项中确认输入状态，再在测试窗内双指移动。峰值至少为 2 才说明 AppKit 收到了并发直接触点。兼容模式下应没有新增的直接触点。若触点未生效，切换兼容输入，无需重启 Mac。


1. 使用单独的已认证测试会话，验证服务端是否声明支持触点消息、是否有控制权限、能否获得唯一目标显示器。保持现有登录、传输保护和桌面授权边界。任何能力未确认时保留兼容输入。
2. 只对直触区域生效。映射可见画布的真实边界，扣除黑边、缩放和偏移，触控板与工具栏不传递触点。一次手势只使用一种输入路径。进入原生模式时避免把双指同时解释为本地缩放。
3. 处理取消、失焦、切换模式、旋转、显示器重建及断开。单次采样若同时出现超过五个活动和释放记录，先释放旧触点，禁止错误复用编号。
4. 在专用测试窗口使用 [AppKit 手势识别器](https://developer.apple.com/documentation/appkit/adopting-gesture-recognizers-in-your-app) 验证同时收到两个直接触点。仅看到滚动、放大、显示器标志或连接成功都不足以验收。

## iPhone Safari 与 macOS 27.3.1 的实测

在单台 2× 虚拟显示器上，使用标准 RFB 3.8 登录后请求扩展初始化只收到了普通回复。回应 Apple 003.889 后，AppKit 测试窗口实际收到了直接触点。重新测试时，AppKit 检测到同时存在的两个直接触点，限定双指的系统平移识别器也多次触发。三指及以上手势尚未在实体设备上确认。

坐标字段宽度是 16 位。按照 65535 的满量程编码时，点击画面中心会落到横纵约 82% 的位置。按实测将横纵满量程改为 40000 后，位于画面 25%、50%、75% 的三个目标均可正常点按。该比例来自测试环境，其他系统版本或显示配置应重新验证。坐标先相对显示画布归一化，避免重复计入 Retina 倍率。
