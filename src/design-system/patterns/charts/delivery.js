import './cartesian.js';
export { init } from './runtime.js';
import { use } from 'echarts/core';
import { ScatterChart } from 'echarts/charts';
import { GraphicComponent, MarkLineComponent } from 'echarts/components';

use([GraphicComponent, ScatterChart, MarkLineComponent]);
