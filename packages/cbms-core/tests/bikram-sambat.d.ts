declare module 'bikram-sambat' {
  const bikram: {
    toBik(greg: string): { year: number; month: number; day: number };
    toGreg(year: number, month: number, day: number): { year: number; month: number; day: number };
  };
  export default bikram;
}
