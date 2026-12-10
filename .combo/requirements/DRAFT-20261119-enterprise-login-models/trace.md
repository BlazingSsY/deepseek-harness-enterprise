# 对照表 —— DRAFT-20261119 企业内网统一登录、后台服务与模型自动接入（一期）

<!-- 由 `combo trace build` 生成，别手改。需求、用例、方案或步骤改了以后，重新生成。 -->

| 需求 | 用例 | 方案 | 步骤 | 检查 |
|---|---|---|---|---|
| R1 | enterprise-server-T1、enterprise-server-T2、enterprise-server-T3、enterprise-server-T4、enterprise-server-T5 | enterprise-server-D1、shared-D6、shared-D7 | S1、S3 | ok |
| R2 | enterprise-server-T2、enterprise-server-T49、enterprise-server-T50、enterprise-server-T51、enterprise-server-T52、enterprise-server-T53、enterprise-server-T61 | enterprise-server-D1、enterprise-server-D4、enterprise-server-D6 | S3、S10、S11、S13 | ok |
| R3 | enterprise-server-T6、enterprise-server-T54、enterprise-server-T55、enterprise-server-T56、enterprise-server-T60、enterprise-server-T62 | enterprise-server-D4、enterprise-server-D6、shared-D6 | S4、S11 | ok |
| R4 | enterprise-server-T57、enterprise-server-T60 | enterprise-server-D4、enterprise-server-D6、shared-D6 | S11 | ok |
| R5 | account-T16、enterprise-server-T10、enterprise-server-T19、enterprise-server-T43、enterprise-server-T58 | account-D3、enterprise-server-D2、enterprise-server-D3、enterprise-server-D4、shared-D1、shared-D2、shared-D6 | S1、S4、S5、S9、S11、S29 | ok |
| R6 | account-T47、account-T48、account-T49、account-T50、account-T51、enterprise-server-T11、enterprise-server-T27、enterprise-server-T28、enterprise-server-T29、enterprise-server-T30、enterprise-server-T31、enterprise-server-T57 | account-D1、account-D5、enterprise-server-D2、enterprise-server-D4、shared-D2、shared-D6 | S4、S7、S8、S10、S11、S27、S32、S71 | ok |
| R7 | enterprise-server-T8、enterprise-server-T9、enterprise-server-T13、enterprise-server-T53、enterprise-server-T59、enterprise-server-T80、enterprise-server-T82、enterprise-server-T83、enterprise-server-T84、enterprise-server-T86 | enterprise-server-D2、enterprise-server-D4、enterprise-server-D5、enterprise-server-D6、shared-D1、shared-D2、shared-D6 | S1、S4、S7、S10、S11、S15 | ok |
| R8 | enterprise-server-T6、enterprise-server-T7、enterprise-server-T12 | enterprise-server-D2、shared-D2 | S4、S8 | ok |
| R9 | enterprise-server-T15、enterprise-server-T16、enterprise-server-T20、enterprise-server-T21、enterprise-server-T26 | enterprise-server-D2、shared-D2、shared-D6 | S5、S6、S8 | ok |
| R10 | enterprise-server-T12、enterprise-server-T22、enterprise-server-T23、enterprise-server-T24、enterprise-server-T25、enterprise-server-T26 | enterprise-server-D2、shared-D2、shared-D6 | S6、S8 | ok |
| R11 | enterprise-server-T33、enterprise-server-T43、intranet-gateway-T11、intranet-gateway-T13 | enterprise-server-D3、intranet-gateway-D2、shared-D1、shared-D3 | S1、S8、S9、S36 | ok |
| R12 | enterprise-server-T32、enterprise-server-T36、enterprise-server-T39、enterprise-server-T68、enterprise-server-T71、enterprise-server-T72 | enterprise-server-D3、enterprise-server-D5、enterprise-server-D6、shared-D6 | S8、S13 | ok |
| R13 | enterprise-server-T35、enterprise-server-T40、enterprise-server-T44、enterprise-server-T69、enterprise-server-T76 | enterprise-server-D3、enterprise-server-D5、shared-D1、shared-D3、shared-D6 | S1、S8、S9、S13、S14 | ok |
| R14 | enterprise-server-T45、enterprise-server-T48、enterprise-server-T70、enterprise-server-T74 | enterprise-server-D3、enterprise-server-D5、shared-D3、shared-D6 | S9、S13 | ok |
| R15 | enterprise-server-T34、enterprise-server-T37、enterprise-server-T39、enterprise-server-T42、enterprise-server-T46、enterprise-server-T60、enterprise-server-T68、enterprise-server-T71、intranet-gateway-T26、model-access-T17、model-access-T21 | enterprise-server-D3、enterprise-server-D5、enterprise-server-D6、shared-D1、shared-D3、shared-D6 | S1、S8、S9、S11、S13、S40、S47 | ok |
| R16 | enterprise-server-T32、enterprise-server-T37、enterprise-server-T38、enterprise-server-T73 | enterprise-server-D3、enterprise-server-D5、shared-D3 | S8、S13 | ok |
| R17 | enterprise-server-T14、enterprise-server-T27 | enterprise-server-D1、enterprise-server-D2、enterprise-server-D4、shared-D2、shared-D6 | S1、S3、S4、S7 | ok |
| R20 | account-T1、account-T2、account-T7、account-T18、account-T19、account-T20、account-T22、account-T46、account-T47、account-T48、account-T35、account-T36、account-T37、account-T38、account-T39、intranet-gateway-T46 | account-D1、account-D4、account-D5、account-D7、intranet-gateway-D1、shared-D2、shared-D5 | S2、S27、S32、S33、S43、S71 | ok |
| R21 | account-T1、account-T6、account-T7、account-T21、account-T47、account-T50、account-T51 | account-D1、account-D4、account-D5、shared-D5 | S27、S32、S71 | ok |
| R22 | account-T2、account-T3、account-T49、account-T42 | account-D1、account-D4、account-D5、shared-D1、shared-D2 | S27、S32、S34 | ok |
| R23 | account-T5、account-T47、account-T49 | account-D1、account-D2、shared-D2、shared-D5 | S2、S27、S28 | ok |
| R24 | account-T8、account-T9、account-T10、account-T11、account-T12、account-T14、account-T19 | account-D2、shared-D2、shared-D5 | S28、S29、S32、S36、S71 | ok |
| R25 | account-T9、account-T11、account-T13、account-T14、account-T15、account-T16、account-T17、account-T45、account-T34 | account-D2、account-D3、account-D4、account-D5、shared-D1、shared-D5 | S2、S28、S29、S32、S71 | ok |
| R26 | account-T45、account-T29、account-T30、account-T31、account-T32、account-T33、account-T34 | account-D4、account-D6、shared-D5 | S32 | ok |
| R27 | account-T22、account-T23、account-T25、account-T26、account-T27、account-T28 | account-D3、account-D4、account-D5、account-D6、shared-D2、shared-D5 | S2、S30、S32 | ok |
| R28 | intranet-gateway-T8、intranet-gateway-T35、model-access-T17、model-access-T18、model-access-T19、model-access-T20、model-access-T21 | model-access-D1、model-access-D2、shared-D5 | S37、S41、S45、S47 | ok |
| R29 | account-T4 | account-D1、account-D5、shared-D2 | S27、S32 | ok |
| R30 | app-boot-T1、app-boot-T6、app-boot-T7、app-boot-T8、app-boot-T64、app-boot-T65、app-boot-T66、app-boot-T67、app-boot-T63 | app-boot-D1、app-boot-D7、shared-D4 | S16、S24 | ok |
| R32 | app-boot-T2、app-boot-T3、app-boot-T4 | app-boot-D1、shared-D4 | S16 | ok |
| R33 | desktop-app-T2、desktop-app-T6、desktop-app-T7、desktop-app-T8、desktop-app-T9、desktop-app-T10、desktop-app-T11、desktop-app-T31、intranet-gateway-T46 | desktop-app-D2、intranet-gateway-D1、shared-D4 | S43、S60、S61、S62 | ok |
| R34 | intranet-gateway-T1、intranet-gateway-T46、intranet-gateway-T47、intranet-gateway-T48、intranet-gateway-T49、intranet-gateway-T50、intranet-gateway-T53、model-access-T6、model-access-T24、model-access-T28、model-access-T30 | intranet-gateway-D1、intranet-gateway-D2、intranet-gateway-D5、model-access-D4、model-access-D5、shared-D4 | S32、S35、S36、S43、S44、S48、S49、S85 | ok |
| R40 | intranet-gateway-T46、model-access-T6、model-access-T27 | intranet-gateway-D1、model-access-D2、model-access-D4、shared-D7 | S43、S44、S48、S71 | ok |
| R41 | intranet-gateway-T6、intranet-gateway-T9 | intranet-gateway-D3、shared-D5 | S37 | ok |
| R42 | intranet-gateway-T1、intranet-gateway-T2、intranet-gateway-T4、intranet-gateway-T5、intranet-gateway-T16、intranet-gateway-T17、intranet-gateway-T18、intranet-gateway-T19、intranet-gateway-T20、intranet-gateway-T22 | intranet-gateway-D1、intranet-gateway-D3 | S35、S38、S39 | ok |
| R43 | intranet-gateway-T20、intranet-gateway-T41、intranet-gateway-T42、intranet-gateway-T43、intranet-gateway-T44、intranet-gateway-T45、model-access-T22、model-access-T25、model-access-T26 | intranet-gateway-D3、model-access-D4 | S38、S42、S48 | ok |
| R44 | intranet-gateway-T18、intranet-gateway-T21、intranet-gateway-T22、intranet-gateway-T23、intranet-gateway-T24、intranet-gateway-T25 | intranet-gateway-D3 | S38、S39 | ok |
| R45 | intranet-gateway-T26、intranet-gateway-T27、intranet-gateway-T28、intranet-gateway-T29、intranet-gateway-T30 | intranet-gateway-D4、shared-D1、shared-D3 | S40 | ok |
| R46 | intranet-gateway-T11、intranet-gateway-T12、intranet-gateway-T13、intranet-gateway-T14、intranet-gateway-T15、intranet-gateway-T23、intranet-gateway-T53 | intranet-gateway-D2、intranet-gateway-D5、shared-D3 | S36、S39、S43、S85 | ok |
| R47 | intranet-gateway-T7、intranet-gateway-T8、intranet-gateway-T10、intranet-gateway-T25、intranet-gateway-T42、intranet-gateway-T46 | intranet-gateway-D1、intranet-gateway-D3、shared-D3、shared-D5、shared-D7 | S37、S39、S42、S43 | ok |
| R48 | intranet-gateway-T3、intranet-gateway-T18、intranet-gateway-T31、intranet-gateway-T32、intranet-gateway-T33、intranet-gateway-T34、intranet-gateway-T35、intranet-gateway-T43、intranet-gateway-T57、model-access-T19 | intranet-gateway-D1、intranet-gateway-D3 | S35、S38、S41、S42、S47 | ok |
| R49 | intranet-gateway-T32、model-access-T3、model-access-T23、model-access-T24、model-access-T29 | model-access-D2、model-access-D4、shared-D11 | S41、S44、S48、S49 | ok |
| R50 | enterprise-server-T73、model-access-T1、model-access-T2、model-access-T3、model-access-T4、model-access-T5、model-access-T8 | model-access-D1、model-access-D2、model-access-D3、shared-D3、shared-D7 | S13、S44、S46、S71 | ok |
| R51 | model-access-T4、model-access-T7、model-access-T8、model-access-T9、model-access-T10、model-access-T11、model-access-T20 | model-access-D1、model-access-D2、model-access-D3 | S44、S45、S46、S47 | ok |
| R52 | model-access-T12、model-access-T13、model-access-T14、model-access-T15、model-access-T16 | model-access-D3 | S46 | ok |
| R53 | intranet-gateway-T36、intranet-gateway-T37、intranet-gateway-T38、intranet-gateway-T39、intranet-gateway-T40 | intranet-gateway-D2、shared-D3 | S36 | ok |
| R54 | model-access-T28、model-access-T29、model-access-T30、model-access-T31、model-access-T32 | model-access-D5、shared-D11 | S49 | ok |
| R60 | app-boot-T51、app-boot-T55 | app-boot-D5 | S73 | ok |
| R61 | app-boot-T53 | app-boot-D5、shared-D7 | S33、S49、S73 | ok |
| R62 | app-boot-T52 | app-boot-D5 | S73 | ok |
| R63 | app-boot-T52 | app-boot-D5 | S73 | ok |
| R64 | app-boot-T52 | app-boot-D5 | S73 | ok |
| R65 | app-boot-T51、app-boot-T54、app-boot-T56、app-boot-T57 | app-boot-D5 | S73、S76 | ok |
| R72 | tool-execution-T26、tool-execution-T27、tool-execution-T28、tool-execution-T29、tool-execution-T30 | shared-D10、tool-execution-D3 | S72、S84 | ok |
| R73 | tool-execution-T1、tool-execution-T4、tool-execution-T7、tool-execution-T11 | shared-D10、tool-execution-D1 | S82、S83 | ok |
| R74 | tool-execution-T2、tool-execution-T3、tool-execution-T5、tool-execution-T6、tool-execution-T8、tool-execution-T9、tool-execution-T10、tool-execution-T12、tool-execution-T13、tool-execution-T14、tool-execution-T15、tool-execution-T16、tool-execution-T17、tool-execution-T18、tool-execution-T19、tool-execution-T20、tool-execution-T21、tool-execution-T22、tool-execution-T23、tool-execution-T24、tool-execution-T25 | shared-D10、tool-execution-D1、tool-execution-D2、tool-execution-D3 | S72、S73、S82、S83、S84、S87 | ok |
| R76 | intranet-gateway-T51、intranet-gateway-T52、intranet-gateway-T53、intranet-gateway-T54、intranet-gateway-T55 | intranet-gateway-D5、shared-D11、tool-execution-D3 | S72、S84、S85 | ok |
| R80 | app-boot-T9、app-boot-T14 | app-boot-D2、desktop-app-D1、desktop-app-D3、shared-D9 | S72、S75、S78 | ok |
| R81 | app-boot-T10、app-boot-T12、app-boot-T15、app-boot-T18 | app-boot-D2、shared-D9 | S75、S77 | ok |
| R82 | app-boot-T34、app-boot-T35、app-boot-T38、app-boot-T40 | app-boot-D2、app-boot-D3、app-boot-D4、shared-D9、shared-D10、tool-execution-D1 | S72、S75、S77、S80、S82 | ok |
| R83 | app-boot-T16、app-boot-T17、app-boot-T19、app-boot-T21、app-boot-T26、app-boot-T30、app-boot-T32、app-boot-T33、app-boot-T40、app-boot-T42、app-boot-T43、app-boot-T44、app-boot-T45 | app-boot-D3、app-boot-D4、shared-D9 | S72、S76、S77、S78、S80 | ok |
| R84 | app-boot-T26、app-boot-T29、app-boot-T31、app-boot-T46、app-boot-T47、app-boot-T48、app-boot-T49、app-boot-T50、app-boot-T54 | app-boot-D2、app-boot-D3、app-boot-D4、shared-D9 | S75、S76、S81 | ok |
| R85 | app-boot-T27、app-boot-T41、intranet-gateway-T56、intranet-gateway-T57、intranet-gateway-T58、intranet-gateway-T59、intranet-gateway-T60 | app-boot-D2、app-boot-D3、app-boot-D4、intranet-gateway-D6、shared-D9 | S72、S75、S76、S77、S79、S80 | ok |
| R87 | client-ui-T1、client-ui-T2、client-ui-T3、client-ui-T4、client-ui-T5、client-ui-T6、client-ui-T7、client-ui-T8、client-ui-T9、client-ui-T10、client-ui-T11、client-ui-T12、client-ui-T13、client-ui-T14、client-ui-T15 | app-boot-D4、client-ui-D1、client-ui-D2、client-ui-D3、shared-D9、shared-D10 | S72、S80、S81、S86、S87 | ok |
| R90 | desktop-app-T21、desktop-app-T22、desktop-app-T23、desktop-app-T25 | desktop-app-D4 | S88 | ok |
| R93 | desktop-app-T24 | desktop-app-D5 | S88 | ok |
| R95 | sessions-T6、sessions-T7、sessions-T8、sessions-T9、sessions-T10 | sessions-D2 | S89 | ok |
| R96 | sessions-T11、sessions-T12、sessions-T13、sessions-T14、sessions-T15 | sessions-D3 | S89 | ok |
| R100 | account-T36、sessions-T1、sessions-T2、sessions-T3、sessions-T4、sessions-T5、sessions-T16 | sessions-D1、shared-D8、shared-D10 | S30、S33、S66、S82、S87 | ok |
| R101 | app-boot-T16、app-boot-T20、app-boot-T21、app-boot-T24、app-boot-T25 | app-boot-D3、shared-D9 | S77、S78 | ok |
| R102 | enterprise-server-T63、enterprise-server-T64、enterprise-server-T65、enterprise-server-T66、enterprise-server-T67 | enterprise-server-D4、enterprise-server-D6、shared-D6 | S12 | ok |
| R103 | enterprise-server-T40、enterprise-server-T41、enterprise-server-T44、enterprise-server-T47、enterprise-server-T48 | enterprise-server-D3、shared-D3 | S9 | ok |
| R104 | enterprise-server-T75、enterprise-server-T76、enterprise-server-T77、enterprise-server-T78、enterprise-server-T79、enterprise-server-T85 | enterprise-server-D3、enterprise-server-D5、enterprise-server-D6、shared-D3、shared-D6 | S1、S8、S14 | ok |
| R105 | enterprise-server-T17、enterprise-server-T18、enterprise-server-T24、enterprise-server-T51、enterprise-server-T81、enterprise-server-T82、enterprise-server-T86 | enterprise-server-D1、enterprise-server-D2、enterprise-server-D5、enterprise-server-D6、shared-D2、shared-D6 | S1、S3、S5、S6、S8、S13、S15 | ok |
| R106 | desktop-app-T1、desktop-app-T2、desktop-app-T4、desktop-app-T5、desktop-app-T11、desktop-app-T12、desktop-app-T14、desktop-app-T15、desktop-app-T31、desktop-app-T32 | desktop-app-D1、desktop-app-D2、shared-D4 | S60、S62 | ok |
| R107 | app-boot-T11、app-boot-T22 | app-boot-D2、app-boot-D3、desktop-app-D1、desktop-app-D3、shared-D9 | S75、S77、S78 | ok |
| R108 | app-boot-T13、app-boot-T28、app-boot-T29、app-boot-T34、app-boot-T36、app-boot-T37、app-boot-T39 | app-boot-D2、app-boot-D3、shared-D9 | S75、S76、S77 | ok |
| R109 | desktop-app-T22、desktop-app-T26、desktop-app-T27、desktop-app-T28、desktop-app-T29、desktop-app-T30 | desktop-app-D4 | S88 | ok |
| R110 | app-boot-T5、app-boot-T6、app-boot-T23、app-boot-T63、desktop-app-T3、desktop-app-T12、desktop-app-T13、desktop-app-T32、desktop-app-T16、desktop-app-T17、desktop-app-T18、desktop-app-T19、desktop-app-T20 | app-boot-D1、app-boot-D7、desktop-app-D1、desktop-app-D2、desktop-app-D3、shared-D4 | S16、S24、S60、S62、S63 | ok |
| R111 | app-boot-T58、app-boot-T59、app-boot-T60、app-boot-T61、app-boot-T62 | app-boot-D6 | S74 | ok |
| R112 | account-T24、account-T25 | account-D3、account-D7、shared-D5 | S30 | ok |
| R114 | account-T40、account-T41、account-T42、account-T43、account-T44 | account-D8、shared-D2 | S3、S34 | ok |

## 问题

没有。

## 标成"不跑"的用例

| 用例 | 原因 |
|---|---|
| account-T39 | 这里只删除代码路径，没有新的共享状态，二次启动由 account-T38 覆盖 |
| account-T43 | 证书库在 Host 进程启动时一次性启用，没有可重复提交的请求；登录重复点击由 account-T6 覆盖 |
| account-T44 | 证书信任是进程级启动设置，没有共享可变状态；并发登录与续期由 account-T7、account-T12 覆盖 |
| app-boot-T8 | 读取是只读操作，不写文件，没有共享状态，并发不产生新行为 |
| app-boot-T15 | 策略只在启动和重组时一次性读取，不监听文件；改写在下次启动生效，没有可测的竞态 |
| app-boot-T20 | 策略层只读，不写 profile 目录；两个进程各自合成，没有共享写入 |
| app-boot-T25 | 桌面应用只启动一个 Host 进程，窗口不各自合成 profile |
| app-boot-T33 | `readProfilePatches` 是同步纯读取，各调用方（`packages/boot/hmr/src/index.ts:943`、`packages/boot/plugin-manager/src/index.ts:466,1252`）各自得到独立结果，没有共享可变状态 |
| app-boot-T39 | 环境变量和参数在启动时一次性读取，进程内没有并发写入点 |
| app-boot-T57 | 发布组合是构建产物里的静态数据，运行时没有并发修改 |
| app-boot-T61 | 门禁是对静态文件的纯检查，没有状态，重复运行结果必然相同 |
| app-boot-T62 | 门禁单进程顺序执行，没有并发入口 |
| app-boot-T66 | 这是编译期类型检查，没有请求，重复运行结果相同 |
| app-boot-T67 | 编译期检查没有共享运行状态 |
| desktop-app-T5 | 两种架构并行打包要两套 Docker 构建环境，测试环境造不出来；脚本按架构分目录写入，由 T4 的确定性保证结果一致 |
| desktop-app-T9 | 门禁只读文件、不写状态，重复运行没有可观察的差别 |
| desktop-app-T10 | 门禁只读文件，没有共享写入，并发没有可构造的冲突 |
| desktop-app-T14 | 重跑工作流依赖真实 CI secrets，测试环境没有；结果一致性由 T4 覆盖 |
| desktop-app-T15 | 每次运行用独立 runner 和容器，没有共享状态；测试环境造不出共享冲突 |
| desktop-app-T20 | 桌面应用是单实例，第二次启动只聚焦已有窗口，造不出两个进程同时读配置 |
| desktop-app-T25 | 品牌名是静态文案，不随运行状态变化，没有可构造的竞争 |
| desktop-app-T30 | DEB 由系统包管理器加锁安装，同一台机器不能并行安装 |
| enterprise-server-T47 | 推理请求本身不幂等，客户端重发就是两次独立推理，后台按两次转发是业务预期；这一点由 T48 的"两次都转发"顺带验证，不单独设用例 |
| intranet-gateway-T5 | 内嵌配置只读，打包后不会被写，不存在并发写；多个 Host 各自独立读取 |
| intranet-gateway-T40 | 注册表按整体替换（atomic replace），正在进行的推理持有自己的模型快照，这里没有可争用的共享写 |
| intranet-gateway-T50 | profile 组合在启动时单线程计算一次，不存在并发入口 |
| intranet-gateway-T55 | 报告只读取状态、不写入，没有可争用的副作用 |
| intranet-gateway-T60 | `systemPolicy` 在启动期冻结为只读服务，`currentProfiles` 采用不可变快照整体替换，不存在并发写竞态 |
| model-access-T32 | 只读页面没有写操作，不存在两次写入争用；列表更新显示已由 model-access-T26 覆盖 |
| tool-execution-T5 | 预设列表是启动时确定的只读数据，没有并发写入可构造 |
| tool-execution-T10 | 进程之间不共享权限状态，没有并发相互影响可构造 |
