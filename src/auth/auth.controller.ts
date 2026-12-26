import { Body, Controller, Get, Patch, Post } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { AuthUser } from '../common/types';
import { GoogleLoginDto, LinkPhoneDto, SetReferrerDto, UpdateProfileDto } from './auth.dto';
import { AuthService } from './auth.service';

@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService) {}

  @Public()
  @Post('google')
  google(@Body() dto: GoogleLoginDto) {
    return this.auth.googleLogin(dto.credential, dto.referralCode);
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.me(user.id);
  }

  @Patch('me')
  update(@CurrentUser() user: AuthUser, @Body() dto: UpdateProfileDto) {
    return this.auth.updateProfile(user.id, dto);
  }

  /** Linked sign-in methods (Google/email today, phone later) */
  @Get('me/identities')
  identities(@CurrentUser() user: AuthUser) {
    return this.auth.identities(user.id);
  }

  @Post('me/phone')
  linkPhone(@CurrentUser() user: AuthUser, @Body() dto: LinkPhoneDto) {
    return this.auth.linkPhone(user.id, dto.phone);
  }

  /** Enter an invite code after signing up (if you joined without the link) */
  @Post('me/referrer')
  setReferrer(@CurrentUser() user: AuthUser, @Body() dto: SetReferrerDto) {
    return this.auth.setReferrer(user.id, dto.code);
  }
}
