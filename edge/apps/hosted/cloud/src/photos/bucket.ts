import * as Cloudflare from "alchemy/Cloudflare";
import { retain } from "alchemy/RemovalPolicy";

export const donorPhotos = Cloudflare.R2.Bucket("DonorPhotos", {}).pipe(retain());
