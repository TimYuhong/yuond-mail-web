export { init } from './runtime.js';
import { use } from 'echarts/core';
import { PieChart } from 'echarts/charts';
import { LegendComponent, TitleComponent } from 'echarts/components';

use([PieChart, TitleComponent, LegendComponent]);
