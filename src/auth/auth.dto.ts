import { IsIn, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';

export class GoogleLoginDto {
  @IsString()
  credential!: string; // Google ID token from Sign-In With Google

  @IsOptional()
  @IsString()
  @MaxLength(20)
  referralCode?: string;
}

export class LinkPhoneDto {
  @Matches(/^(\+?91)?[6-9]\d{9}$/, { message: 'Enter a valid 10-digit mobile number' }) phone!: string;
}

export class SetReferrerDto {
  @IsString() @Length(4, 20) code!: string;
}

export class UpdateProfileDto {
  @IsOptional() @IsString() @Length(2, 80) name?: string;
  @IsOptional() @Matches(/^[6-9]\d{9}$/, { message: 'Enter a valid 10-digit mobile number' }) phone?: string;
  @IsOptional() @IsString() @MaxLength(300) addressLine?: string;
  @IsOptional() @Matches(/^\d{6}$/, { message: 'Pincode must be 6 digits' }) pincode?: string;
  @IsOptional() @IsString() villageId?: string;
  @IsOptional() @IsIn(['en', 'te']) preferredLang?: string;
  @IsOptional() @IsNumber() @Min(-90) @Max(90) latitude?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) longitude?: number;
}
