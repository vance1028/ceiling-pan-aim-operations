# 设备通讯与现场资料

各替身端口只监听本机。启动输出的 mode 分别采用 line（UTF-8 JSON 行）、binary（大端两字节长度和 UTF-8 JSON）和 udp（单报文 UTF-8 JSON）。TCP 连接的分块不等于消息边界，单条有效负载最长 16384 字节。UDP 首次接收设备推送之前发 op=listen。其他端可发 hello。每条请求带 id，设备回报 received 只确认接收，实际观测独立推送。history 可带 boot、after，读取设备当前代次保留的记录和最近收件确认，并报告是否有 gap。不同设备的启动周期与数据位置分别解释。

控制端用 JSON 行。advance 的 to 将模拟时钟前推并送出已有来件。inject 带 id（设备名）、kind 和 body，可发送新的原始观测。isolate、connect、restart、drop-reply 指定一个 id，分别用于模拟断接、重新接触、单设备启动以及丢失下条接收确认。requests 显示各设备真实收到的请求。台架不替运营人员决定物理结果。不同业务设备的 payload 见下列字段说明。

pose 含 camera、boot、rail、position、angle、seenMarker。cover 给 asset、camera、position、angle、range、blind 和 image；mask 给 corridor、region、status、from、to；reserve 给 operator、zone、begin、end、phase。旧摄像机只报端点观察，模拟图块为合成 8 位灰度，range 是标杆参考坐标，不能直接等于已批准面积。 当两台进入共有区时至少保留一方制停边界，再交另一方观测声明。外部新线槽可能改变真实视角。每个新取像触发与模拟设备独立读回关联。
