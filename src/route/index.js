// wish route：离线、懂规则的网格布线器。说明见 docs/route.md、docs/route-edit.md。
export { routeDesign, islandsOf } from './router.js';
export { diagnose } from './diagnose.js';
export { formatRoute, formatFailure } from './report.js';
export { explainNet, formatExplain, parseSketch, evaluateTracks } from './explain.js';
export { simplifyBends, orthogonalize, straighten, mergeCollinear } from './post.js';
export { daisyChainOrders, routeByDaisyChain } from './optimize.js';
export { DEFAULTS, ROUTER_VERSION, ROUTE_VARIANTS, DEFAULT_MULTI_VARIANTS, resolveDefaultMultiVariants, resolveParams } from './params.js';
export { routeVariants, routeVariantsSync, selectBestVariant, normalizeVariantCount, autoConcurrency, formatVariantsSummary, MAX_VARIANTS } from './variants.js';
export {
  REVIEW_DEFAULTS, computeRouteInputHash, resolveReviewDir, loadReviewState, saveReviewState, describeWorseItems,
  initReviewFromRouted, reviewStart, reviewShow, reviewTry, reviewPick, reviewDone,
  formatReviewStart, formatReviewShow, formatReviewTry, formatReviewPick, formatReviewDone
} from './review.js';
export { parseRegion, parsePadRef, parseElementRef, resolvePointRef, trackId, segId, viaId, cellOfPoint } from './ref.js';
export { resolveProvenance, buildProvenance, writeProvenance, matchReadbackProvenance, trackFingerprint, viaFingerprint, isManualSource, routesHash } from './provenance.js';
export { editRoutes, formatEditReport, isPipelineWorkDir } from './edit.js';
export { findHotspots, formatHotspots, HOTSPOT_KINDS } from './hotspots.js';
export { renderRouteSvg, regionInventory, formatRegionInventory, writePreviewFiles, svgToPng, findHeadlessBrowser } from './preview.js';
export { checkRoutePlan, verifyChainTopology, evaluatePlanCompliance, formatPlanCheck, formatPlanCompliance, parseRegionList, clipSegmentOutsideRect } from './plan.js';
export { stitchGroundVias } from './stitch.js';
export { eliminateVias } from './via-elim.js';
