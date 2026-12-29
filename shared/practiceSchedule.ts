export type ReviewOutcome = "again" | "hard" | "good" | "easy";
const delays:Record<ReviewOutcome,number>={again:10*60_000,hard:24*60*60_000,good:3*24*60*60_000,easy:7*24*60*60_000};
export function nextReviewAt(review:{outcome:ReviewOutcome;reviewedAt:Date|string}):number {
  return new Date(review.reviewedAt).getTime()+delays[review.outcome];
}
export function latestReviews<T extends {id:number;flashcardId:number;reviewedAt:Date|string}>(reviews:T[]):Map<number,T>{
  const latest=new Map<number,T>();
  for(const review of reviews){
    const old=latest.get(review.flashcardId);
    if(!old||new Date(review.reviewedAt).getTime()>new Date(old.reviewedAt).getTime()||(+new Date(review.reviewedAt)===+new Date(old.reviewedAt)&&review.id>old.id))latest.set(review.flashcardId,review);
  }
  return latest;
}
