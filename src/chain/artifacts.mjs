import {readFileSync} from 'node:fs';
const build=JSON.parse(readFileSync(new URL('../../contracts/compiled.json',import.meta.url),'utf8'));
export const artifacts=()=>build;
