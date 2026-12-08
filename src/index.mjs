// 维修台项目的库入口：外部脚本/测试可直接引用这些稳定对象与纯规则函数。

export { parseFixture, loadFixture, MARKERS, OPTICS, CAMERA_BY_DEVICE, DEVICE_BY_CAMERA } from './config.mjs';
export { MaintenanceConsole } from './console.mjs';
export { FieldObserver } from './observer.mjs';
export { EvidenceStore, decodeGrayImage } from './evidence.mjs';
export { World } from './world.mjs';
export { evaluateCover, analyzeRequest, summarizeAnalysis, FACE_CAP } from './coverage.mjs';
export { checkMove, captureFeasibility, chooseSupplementCamera, resolveTargetInterval } from './planner.mjs';
export { verifySweep } from './sweep.mjs';
export { startControlService, dispatchConsoleOp } from './service.mjs';
export { startWeb } from './web.mjs';
export {
  normalizeInterval,
  normalizeIntervalList,
  unionRanges,
  subtractRanges,
  gridCells,
  cellsToRuns,
  intersection,
  intersects,
  midpoint,
  lengthOf,
} from './interval.mjs';
export { DeviceClient, BenchController } from './transport.mjs';
export { start as startBench, frame as benchFrame, consume } from '../tools/bench.mjs';
