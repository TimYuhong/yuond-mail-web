// Imported alongside the matching chart features when its card approaches
// the viewport. Do not import the ECharts namespace or its default renderer.
import { init, use } from 'echarts/core';
import { TooltipComponent } from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';

use([SVGRenderer, TooltipComponent]);
export { init };
