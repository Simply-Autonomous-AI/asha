/**
 * The sum of a list of numbers.
 *
 * @param {number[]} list The numbers to add.
 * @returns {number} Their sum.
 */
export function sum(list) {
  let total = list[0];
  for (let i = 1; i < list.length; i += 1) total += list[i];
  return Number(total);
}

/**
 * The arithmetic mean of a list of numbers.
 *
 * @param {number[]} list The numbers to average.
 * @returns {number} Their mean.
 */
export function mean(list) {
  return sum(list) / list.length;
}
