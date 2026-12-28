import { createSave } from './save.ts';

// Starter screen: replace it with the first slice of the plan.
const visits = createSave('visits', 1, (v): v is number => typeof v === 'number');
const app = document.querySelector<HTMLElement>('#app')!;
let count = visits.load(0);

const title = document.createElement('h1');
title.textContent = document.title;
const line = document.createElement('p');
line.id = 'count';
const button = document.createElement('button');
button.textContent = 'Başla';
const show = () => { line.textContent = `Başlangıç sayısı: ${count}`; };
button.addEventListener('click', () => {
  count += 1;
  visits.store(count);
  show();
});
show();
app.append(title, line, button);
